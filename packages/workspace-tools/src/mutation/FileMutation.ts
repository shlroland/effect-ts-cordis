import { ToolError } from "@etsc/agent-runtime"
import { Effect, FileSystem, Path, Semaphore } from "effect"
import { makeStrictUtf8Decoder } from "../text/Utf8.ts"

export type MutateFile = (
  input:
    & { readonly path: string }
    & (
      | { readonly kind: "write"; readonly content: string }
      | { readonly kind: "edit"; readonly replace: (content: string) => Effect.Effect<string, ToolError> }
    )
) => Effect.Effect<{ readonly path: string; readonly bytesWritten: number }, ToolError>

export const makeFileMutation = Effect.fnUntraced(function*(cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const mutations = yield* Semaphore.make(1)
  const encoder = new TextEncoder()

  const mutate: MutateFile = (input) => {
    const path = paths.resolve(cwd, input.path)
    const directory = paths.dirname(path)
    const fail = (message: string) => new ToolError({ message: `Cannot ${input.kind} ${path}: ${message}` })
    return mutations.withPermit(
      Effect.gen(function*() {
        const target = yield* fs.lstat(path).pipe(
          Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.void)
        )
        if (target !== undefined && target.type !== "File") return yield* fail("expected a regular file")

        let content: string
        if (input.kind === "edit") {
          if (target === undefined) return yield* fail("file does not exist")
          const original = yield* fs.readFile(path)
          const text = yield* Effect.try({
            try: () => makeStrictUtf8Decoder().decode(original),
            catch: () => fail("invalid UTF-8; only text files are supported")
          })
          if (text.includes("\0")) return yield* fail("binary content is not supported")
          content = yield* input.replace(text)
        } else {
          content = input.content
          yield* fs.makeDirectory(directory, { recursive: true })
        }

        const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".etsc-write-" })
        const temporaryPath = paths.join(staging, "content")
        const bytes = encoder.encode(content)
        yield* fs.writeFile(temporaryPath, bytes).pipe(Effect.uninterruptible)
        if (target !== undefined) yield* fs.chmod(temporaryPath, target.mode & 0o777)
        yield* fs.rename(temporaryPath, path).pipe(Effect.uninterruptible)
        return { path, bytesWritten: bytes.byteLength }
      }).pipe(
        Effect.scoped,
        Effect.mapError((error) => error instanceof ToolError ? error : fail(error.message))
      )
    )
  }
  return mutate
})
