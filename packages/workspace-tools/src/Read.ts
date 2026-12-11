import { makeTool, ToolError } from "@etsc/agent-runtime"
import { Effect, FileSystem, Path, Schema } from "effect"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
export const ReadInput = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
  offset: Schema.optional(PositiveInt),
  limit: Schema.optional(PositiveInt)
})
export const ReadOptions = Schema.Struct({
  cwd: Schema.String.check(Schema.isMinLength(1)),
  maxLines: Schema.optional(PositiveInt),
  maxBytes: Schema.optional(PositiveInt)
})
export type ReadOptions = typeof ReadOptions.Type

export const makeReadTool = Effect.fnUntraced(function*(options: ReadOptions) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  if (!paths.isAbsolute(options.cwd)) return yield* new ToolError({ message: "cwd must be absolute" })
  const maxLines = options.maxLines ?? 2000
  const maxBytes = options.maxBytes ?? 50 * 1024
  const encoder = new TextEncoder()
  return makeTool({
    name: "read",
    description:
      `Read a UTF-8 text file. Paths are relative to ${options.cwd} or absolute. offset is a 1-based line number. Returns at most ${maxLines} lines and ${maxBytes} UTF-8 bytes; use continuation.offset to continue.`,
    inputSchema: Schema.toStandardSchemaV1(ReadInput),
    parallelSafe: true,
    run: (input) =>
      Effect.scoped(Effect.gen(function*() {
        const path = paths.resolve(options.cwd, input.path)
        const fail = (message: string) => new ToolError({ message: `Cannot read ${path}: ${message}` })
        const offset = input.offset ?? 1
        const limit = Math.min(input.limit ?? maxLines, maxLines)
        if ((yield* fs.stat(path)).type !== "File") return yield* fail("expected a regular text file")
        const file = yield* fs.open(path)
        const info = yield* file.stat
        if (info.type !== "File") return yield* fail("expected a regular text file")
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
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
        return {
          path,
          content: lines.join(""),
          range: lines.length === 0 ? null : { startLine: offset, endLine: offset + lines.length - 1 },
          continuation: more ? { kind: "next", offset: offset + lines.length } : { kind: "end" }
        }
      })).pipe(Effect.mapError((error) =>
        error instanceof ToolError ? error : new ToolError({ message: `Cannot read ${input.path}: ${String(error)}` })
      ))
  })
})
