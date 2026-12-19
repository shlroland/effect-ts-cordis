import { Effect, FileSystem, Path, Schema } from "effect"
import { makeStrictUtf8Decoder } from "../text/Utf8.ts"
import { isWithinWorkspace } from "./Workspace.ts"

export class WorkspaceInstructionsError
  extends Schema.TaggedError<WorkspaceInstructionsError>()("WorkspaceInstructionsError", {
    message: Schema.String
  })
{}

export const failure = (message: string) => new WorkspaceInstructionsError({ message })

export const makeInstructionReader = Effect.fnUntraced(function*(root: string, maxFileBytes: number) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const resolve = Effect.fnUntraced(function*(path: string) {
    const resolved = yield* fs.realPath(path).pipe(
      Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.void)
    )
    if (!isWithinWorkspace(paths, root, resolved ?? path)) {
      return yield* failure(`Instruction path is outside workspace root: ${path}`)
    }
    return resolved
  })

  const read = Effect.fnUntraced(function*(path: string) {
    if ((yield* fs.stat(path)).type !== "File") return yield* failure(`Expected an instruction file: ${path}`)
    const file = yield* fs.open(path)
    if ((yield* file.stat).type !== "File") return yield* failure(`Expected an instruction file: ${path}`)

    const decoder = makeStrictUtf8Decoder()
    const buffer = new Uint8Array(8192)
    let total = 0
    let text = ""
    while (true) {
      const view = buffer.subarray(0, Math.min(buffer.byteLength, maxFileBytes - total + 1))
      const count = yield* file.read(view)
      total += count
      if (total > maxFileBytes) return yield* failure(`Instruction file exceeds ${maxFileBytes} bytes: ${path}`)
      text += yield* Effect.try({
        try: () => decoder.decode(view.subarray(0, count), { stream: count > 0 }),
        catch: () => failure(`Instruction file is not valid UTF-8: ${path}`)
      })
      if (count === 0) return text.replace(/^\uFEFF/u, "")
    }
  }, Effect.scoped)

  return { resolve, read }
})
