import type { Binding } from "@etsc/environment"
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { makeStrictUtf8Decoder } from "../text/Utf8.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
export const ReadOptions = Schema.Struct({
  cwd: Schema.String.check(Schema.isMinLength(1)),
  maxLines: Schema.optional(PositiveInt),
  maxBytes: Schema.optional(PositiveInt)
})
export type ReadOptions = typeof ReadOptions.Type

export class FileReadError extends Schema.TaggedError<FileReadError>()("FileReadError", {
  message: Schema.String
}) {}

type ReadRequest = {
  readonly path: string
  readonly offset?: number | undefined
  readonly limit?: number | undefined
}

type ReadPage = {
  readonly path: string
  readonly content: string
  readonly range: { readonly startLine: number; readonly endLine: number } | null
  readonly continuation: { readonly kind: "next"; readonly offset: number } | { readonly kind: "end" }
}

export class FileReader extends Context.Service<FileReader, {
  readonly cwd: string
  readonly maxLines: number
  readonly maxBytes: number
  readonly read: (request: ReadRequest) => Effect.Effect<ReadPage, FileReadError>
}>()("@etsc/workspace-tools/FileReader") {
  static readonly layer = (options: ReadOptions) => Layer.effect(FileReader, makeFileReader(options))
}

const makeFileReader = Effect.fnUntraced(function*(options: ReadOptions) {
  return yield* makeReaderWith(options, { files: yield* FileSystem.FileSystem, path: yield* Path.Path })
})

type ReaderEnvironment = Pick<Binding, "path" | "files">

export const makeReaderWith = Effect.fnUntraced(function*(options: ReadOptions, env: ReaderEnvironment) {
  const { files: fs, path: paths } = env
  const { cwd, maxLines = 2000, maxBytes = 50 * 1024 } = options
  if (!paths.isAbsolute(cwd)) return yield* new FileReadError({ message: "cwd must be absolute" })
  const encoder = new TextEncoder()

  const read = (input: ReadRequest): Effect.Effect<ReadPage, FileReadError> =>
    Effect.scoped(Effect.gen(function*() {
      const path = paths.resolve(cwd, input.path)
      const fail = (message: string) => new FileReadError({ message: `Cannot read ${path}: ${message}` })
      const offset = input.offset ?? 1
      const limit = Math.min(input.limit ?? maxLines, maxLines)
      if ((yield* fs.stat(path)).type !== "File") return yield* fail("expected a regular text file")
      const file = yield* fs.open(path)
      const info = yield* file.stat
      if (info.type !== "File") return yield* fail("expected a regular text file")
      const decoder = makeStrictUtf8Decoder()
      const buffer = new Uint8Array(8192)
      const lines: Array<string> = []
      let pending = ""
      let pendingBytes = 0
      let line = 1
      let bytes = 0
      let eof = false
      let more = false
      const accept = (text: string) => {
        if (line++ < offset) return
        if (lines.length >= limit || bytes + encoder.encode(text).length > maxBytes) {
          more = true
          return
        }
        lines.push(text)
        bytes += encoder.encode(text).length
      }
      while (!eof && !more) {
        const count = yield* file.read(buffer)
        eof = count === 0
        const decoded = yield* Effect.try({
          try: () => decoder.decode(buffer.subarray(0, count), { stream: !eof }),
          catch: () => fail("invalid UTF-8; only text files are supported")
        })
        if (decoded.includes("\0")) return yield* fail("binary content is not supported")
        for (const char of decoded) {
          if (line >= offset) {
            pending += char
            pendingBytes += encoder.encode(char).length
          }
          if (char === "\n") {
            accept(pending)
            pending = ""
            pendingBytes = 0
            if (more) break
          } else if (line >= offset && pendingBytes > maxBytes) {
            if (lines.length === 0) {
              return yield* fail(`line ${line} exceeds ${maxBytes} bytes`)
            }
            more = true
            break
          }
        }
        if (eof && !more && pending.length > 0) accept(pending)
      }
      if (lines.length === 0 && more) {
        return yield* fail(`line ${offset} exceeds ${maxBytes} bytes`)
      }
      if (lines.length === 0 && offset > 1) return yield* fail(`offset ${offset} is beyond end of file`)
      const page: ReadPage = {
        path,
        content: lines.join(""),
        range: lines.length === 0 ? null : { startLine: offset, endLine: offset + lines.length - 1 },
        continuation: more ? { kind: "next", offset: offset + lines.length } : { kind: "end" }
      }
      return page
    })).pipe(Effect.mapError((error) =>
      error instanceof FileReadError
        ? error
        : new FileReadError({ message: `Cannot read ${input.path}: ${String(error)}` })
    ))

  return FileReader.of({ cwd, maxLines, maxBytes, read })
})
