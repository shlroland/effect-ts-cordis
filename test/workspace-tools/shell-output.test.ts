import { expect, test } from "bun:test"
import { Effect, FileSystem, PlatformError, Schema } from "effect"
import { layer } from "../../packages/loader/src/Live.ts"
import { captureShellOutput } from "../../packages/workspace-tools/src/shell/ShellOutput.ts"

const encoder = new TextEncoder()
const decodeLog = Schema.decodeUnknownSync(Schema.Struct({ fullOutputPath: Schema.String }))

test("shell output keeps an exact byte budget and saves every chunk when the buffer wraps", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const output = captureShellOutput(fs, directory, 8192, 10)
      const prefix = "a".repeat(4096)
      const next = "b".repeat(4096)

      yield* output.collect(encoder.encode(prefix))
      yield* output.collect(encoder.encode(next))
      expect(output.result(true)).toEqual({ output: prefix + next, truncated: false })

      yield* output.collect(encoder.encode("cd"))
      const result = output.result(true)
      expect(result).toEqual({
        output: prefix.slice(2) + next + "cd",
        truncated: true,
        fullOutputPath: expect.any(String)
      })
      expect(yield* fs.readFileString(decodeLog(result).fullOutputPath)).toBe(prefix + next + "cd")
    })).pipe(Effect.provide(layer))
  ))

test("shell output counts lines across chunks and starts the preview at a complete line", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const output = captureShellOutput(fs, directory, 8, 2)

      yield* output.collect(new Uint8Array())
      expect(output.result(true)).toEqual({ output: "", truncated: false })

      yield* output.collect(encoder.encode("a\nb"))
      expect(output.result(true)).toEqual({ output: "a\nb", truncated: false })
      yield* output.collect(encoder.encode("\n"))
      expect(output.result(true)).toEqual({ output: "a\nb\n", truncated: false })

      yield* output.collect(encoder.encode("c\n"))
      expect(output.result(true)).toEqual({ output: "b\nc\n", truncated: true, fullOutputPath: expect.any(String) })
      yield* output.collect(encoder.encode("你d\n"))
      const result = output.result(true)
      expect(result).toEqual({ output: "c\n你d\n", truncated: true, fullOutputPath: expect.any(String) })
      expect(yield* fs.readFileString(decodeLog(result).fullOutputPath)).toBe("a\nb\nc\n你d\n")
    })).pipe(Effect.provide(layer))
  ))

test("shell output omits an unfinished UTF-8 character from a timeout preview", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const output = captureShellOutput(fs, directory, 4, 2)
      const character = encoder.encode("你")

      yield* output.collect(encoder.encode("skip\nok"))
      yield* output.collect(character.subarray(0, 2))
      const timedOut = output.result(false)
      expect(timedOut).toEqual({ output: "ok", truncated: true, fullOutputPath: expect.any(String) })
      const { fullOutputPath } = decodeLog(timedOut)
      expect(yield* fs.readFile(fullOutputPath)).toEqual(encoder.encode("skip\nok你").slice(0, -1))
      expect(output.result(true).output).toBe("ok\uFFFD")
    })).pipe(Effect.provide(layer))
  ))

test("shell output keeps collecting the preview when a log append fails", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const failure = PlatformError.systemError({
        _tag: "WriteZero",
        module: "FileSystem",
        method: "writeAll",
        description: "shell log write failed"
      })
      let failWrites = false
      const disk = {
        ...fs,
        open: (...args: Parameters<typeof fs.open>) =>
          fs.open(...args).pipe(Effect.map((file) => ({
            ...file,
            writeAll: (bytes: Uint8Array) => failWrites ? Effect.fail(failure) : file.writeAll(bytes)
          })))
      }
      const output = captureShellOutput(disk, directory, 4, 2)

      yield* output.collect(encoder.encode("abcde"))
      const { fullOutputPath } = decodeLog(output.result(true))
      failWrites = true
      yield* output.collect(encoder.encode("fg"))
      failWrites = false
      yield* output.collect(encoder.encode("hi"))

      expect(output.result(true)).toEqual({ output: "fghi", truncated: true, fullOutputError: failure.message })
      expect(yield* fs.readFileString(fullOutputPath)).toBe("abcde")
    })).pipe(Effect.provide(layer))
  ))
