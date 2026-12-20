import { ToolError } from "@etsc/agent-runtime"
import { operationErrorMessage, type WorkspaceAccess } from "@etsc/environment"
import { Effect, type Path, Semaphore } from "effect"
import { makeStrictUtf8Decoder } from "../text/Utf8.ts"

export type MutateFile = (
  input:
    & { readonly path: string }
    & (
      | { readonly kind: "write"; readonly content: string }
      | { readonly kind: "edit"; readonly replace: (content: string) => Effect.Effect<string, ToolError> }
    )
) => Effect.Effect<{ readonly path: string; readonly bytesWritten: number }, ToolError>

export const makeFileMutation = Effect.fnUntraced(function*(cwd: string, paths: Path.Path, fs: WorkspaceAccess) {
  const mutations = yield* Semaphore.make(1)
  const encoder = new TextEncoder()

  const mutate: MutateFile = (input) => {
    const path = paths.resolve(cwd, input.path)
    const fail = (message: string) => new ToolError({ message: `Cannot ${input.kind} ${path}: ${message}` })
    return mutations.withPermit(
      Effect.gen(function*() {
        let content: string
        let expected: Uint8Array | undefined
        if (input.kind === "edit") {
          const original = yield* fs.snapshot(path)
          expected = original
          const text = yield* Effect.try({
            try: () => makeStrictUtf8Decoder().decode(original),
            catch: () => fail("invalid UTF-8; only text files are supported")
          })
          if (text.includes("\0")) return yield* fail("binary content is not supported")
          content = yield* input.replace(text)
        } else {
          content = input.content
        }
        const bytes = encoder.encode(content)
        yield* fs.commit({ path, bytes, ...(expected ? { expected } : {}) })
        return { path, bytesWritten: bytes.byteLength }
      }).pipe(
        Effect.mapError((error) => error instanceof ToolError ? error : fail(operationErrorMessage(error)))
      )
    )
  }
  return mutate
})
