import { Context, Effect, Fiber, FileSystem, Layer, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Buffer } from "node:buffer"
import { makeStrictUtf8Decoder } from "../text/Utf8.ts"

const MaxStdoutBytes = 16 * 1024 * 1024
const MaxStderrBytes = 8 * 1024
const MaxPreviewLength = 2000

const TextOrBytes = Schema.Union([Schema.Struct({ text: Schema.String }), Schema.Struct({ bytes: Schema.String })])
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  type: Schema.String,
  data: Schema.Unknown
})))
const decodeMatch = Schema.decodeUnknownEffect(Schema.Struct({
  path: TextOrBytes,
  lines: TextOrBytes,
  line_number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  submatches: Schema.Array(Schema.Struct({ start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }))
}))

class RipgrepError extends Schema.TaggedError<RipgrepError>()("RipgrepError", {
  message: Schema.String
}) {}

class RipgrepOutputLimit extends Schema.TaggedError<RipgrepOutputLimit>()("RipgrepOutputLimit", {}) {}

type SearchRequest = {
  readonly pattern: string
  readonly path?: string | undefined
  readonly glob?: string | undefined
  readonly literal?: boolean | undefined
  readonly caseSensitive?: boolean | undefined
  readonly limit: number
  readonly maxOutputBytes: number
}

type Match = {
  readonly path: string
  readonly line: number
  readonly text: string
  readonly textTruncated?: true
}

type SearchResult = { readonly matches: ReadonlyArray<Match>; readonly truncated: boolean }
type RipgrepOptions = { readonly cwd: string; readonly rgPath?: string | undefined; readonly timeoutMs: number }

export class Ripgrep extends Context.Service<Ripgrep, {
  readonly search: (request: SearchRequest) => Effect.Effect<SearchResult, RipgrepError>
}>()("@etsc/workspace-tools/Ripgrep") {
  static readonly layer = (options: RipgrepOptions) => Layer.effect(Ripgrep, makeRipgrep(options))
}

const failure = (message: string) => new RipgrepError({ message })

const readPath = (data: typeof TextOrBytes.Type) =>
  Effect.try({
    try: () => "text" in data ? data.text : makeStrictUtf8Decoder().decode(Buffer.from(data.bytes, "base64")),
    catch: () => failure("Search found a file whose path is not valid UTF-8. Narrow the search to a different path.")
  })

const preview = (data: typeof TextOrBytes.Type, matchOffset: number) => {
  const line = "text" in data ? data.text : Buffer.from(data.bytes, "base64").toString("utf8")
  const text = line.replace(/\r?\n$/u, "")
  if (text.length <= MaxPreviewLength) return { text }

  // ripgrep indexes UTF-8 bytes, while String.slice indexes UTF-16 code units.
  const bytes = "text" in data ? Buffer.from(line, "utf8") : Buffer.from(data.bytes, "base64")
  const at = bytes.subarray(0, matchOffset).toString("utf8").length
  let start = Math.max(0, Math.min(at - MaxPreviewLength / 2, text.length - MaxPreviewLength))
  let end = start + MaxPreviewLength
  if (/[\uDC00-\uDFFF]/u.test(text.charAt(start))) start++
  if (/[\uDC00-\uDFFF]/u.test(text.charAt(end))) end--
  return {
    text: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
    textTruncated: true as const
  }
}

const makeRipgrep = Effect.fnUntraced(function*(options: RipgrepOptions) {
  return yield* makeRipgrepWith(options, {
    files: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    spawner: yield* ChildProcessSpawner.ChildProcessSpawner
  })
})

type SearchEnvironment = {
  readonly path: Path.Path
  readonly files: Pick<FileSystem.FileSystem, "stat">
  readonly spawner: Pick<ChildProcessSpawner.ChildProcessSpawner["Service"], "spawn">
}

export const makeRipgrepWith = Effect.fnUntraced(function*(
  { cwd, rgPath, timeoutMs }: RipgrepOptions,
  { files: fs, path: paths, spawner }: SearchEnvironment
) {
  if (!paths.isAbsolute(cwd)) return yield* failure("cwd must be absolute")
  if (rgPath !== undefined && !paths.isAbsolute(rgPath)) return yield* failure("rgPath must be absolute")

  const search = Effect.fnUntraced(
    function*(input: SearchRequest) {
      const target = paths.resolve(cwd, input.path ?? ".")
      const info = yield* fs.stat(target).pipe(Effect.mapError((error) => failure(error.message)))
      if (info.type !== "File" && info.type !== "Directory") {
        return yield* failure(`Cannot search ${target}: expected a file or directory`)
      }
      const directory = info.type === "Directory" ? target : paths.dirname(target)
      const entry = info.type === "Directory" ? "." : `.${paths.sep}${paths.basename(target)}`
      const command = rgPath ?? "rg"
      const args = [
        "--no-config",
        "--json",
        "--hidden",
        ...(input.literal ? ["--fixed-strings"] : []),
        ...(input.caseSensitive === false ? ["--ignore-case"] : []),
        ...(input.glob === undefined ? [] : [`--glob=${input.glob}`]),
        "--glob=!**/.git/**",
        "--",
        input.pattern,
        entry
      ]
      const child = yield* spawner.spawn(ChildProcess.make(command, args, {
        cwd: directory,
        stdin: "ignore",
        forceKillAfter: "1 second"
      })).pipe(Effect.mapError((error) =>
        failure(
          error.reason._tag === "NotFound"
            ? `Cannot find ripgrep (${command}). Install ripgrep on PATH or configure an absolute rgPath.`
            : `Cannot start ripgrep (${command}): ${error.message}`
        )
      ))

      const stderr = new Uint8Array(MaxStderrBytes)
      let stderrSize = 0
      const drainingStderr = yield* Stream.runForEach(child.stderr, (chunk) =>
        Effect.sync(() => {
          const prefix = chunk.subarray(0, stderr.length - stderrSize)
          stderr.set(prefix, stderrSize)
          stderrSize += prefix.length
        })).pipe(Effect.forkScoped)

      const matches: Array<Match> = []
      const encoder = new TextEncoder()
      let outputBytes = 0
      let stdoutBytes = 0
      let truncated = false
      const output = child.stdout.pipe(
        Stream.tap((chunk) => {
          stdoutBytes += chunk.byteLength
          return stdoutBytes > MaxStdoutBytes ? Effect.fail(new RipgrepOutputLimit()) : Effect.void
        }),
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => line.length > 0)
      )
      yield* Stream.runForEachWhile(
        output,
        Effect.fnUntraced(function*(line) {
          const event = yield* decodeEvent(line).pipe(Effect.mapError(() => failure("Invalid JSON from ripgrep")))
          if (event.type !== "match") return true
          if (matches.length === input.limit) {
            truncated = true
            return false
          }
          const match = yield* decodeMatch(event.data).pipe(
            Effect.mapError(() => failure("Invalid match record from ripgrep"))
          )
          const path = paths.resolve(directory, yield* readPath(match.path))
          const row = { path, line: match.line_number, ...preview(match.lines, match.submatches[0]?.start ?? 0) }
          const rowBytes = encoder.encode(JSON.stringify(row)).length + Number(matches.length > 0)
          if (outputBytes + rowBytes > input.maxOutputBytes) {
            truncated = true
            return false
          }
          outputBytes += rowBytes
          matches.push(row)
          return true
        })
      ).pipe(Effect.catchTag("RipgrepOutputLimit", () =>
        Effect.sync(() => {
          truncated = true
        })))

      if (truncated) return { matches, truncated }
      const code = yield* child.exitCode
      yield* Fiber.join(drainingStderr)
      if (code !== 0 && code !== 1) {
        const diagnostic = new TextDecoder().decode(stderr.subarray(0, stderrSize)).trim()
        return yield* failure(diagnostic || `Ripgrep exited with code ${code}`)
      }
      return { matches, truncated }
    },
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.fail(failure(`Search timed out after ${timeoutMs} ms. Narrow path or pattern and try again.`))
    }),
    Effect.mapError((error) => error instanceof RipgrepError ? error : failure(error.message))
  )

  return Ripgrep.of({ search })
})
