import { SystemPrompt } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, FileSystem, Path, type PlatformError, Schema } from "effect"
import { parseDocument } from "yaml"
import { makeStrictUtf8Decoder } from "../text/Utf8.ts"
import { isWithinWorkspace, Workspace } from "./Workspace.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Options = Schema.Struct({
  instructions: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  maxFileBytes: Schema.optional(PositiveInt),
  maxTotalBytes: Schema.optional(PositiveInt)
})
export type WorkspaceInstructionsOptions = typeof Options.Type

class WorkspaceInstructionsError
  extends Schema.TaggedError<WorkspaceInstructionsError>()("WorkspaceInstructionsError", {
    message: Schema.String
  })
{}

const failure = (message: string) => new WorkspaceInstructionsError({ message })

function cursorBody(text: string): string | undefined {
  const header = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/mu.exec(text)
  if (header?.index !== 0) return undefined
  const document = parseDocument(header[1] ?? "")
  const error = document.errors[0]
  if (error !== undefined) throw error
  return document.get("alwaysApply") === true ? text.slice(header[0].length) : undefined
}

const loadInstructions = Effect.fnUntraced(function*(options: WorkspaceInstructionsOptions) {
  const { cwd, root } = yield* Workspace
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const { instructions = [], maxFileBytes = 16 * 1024, maxTotalBytes = 64 * 1024 } = options
  const parts: Array<string> = []
  const seen = new Set<string>()
  const encoder = new TextEncoder()
  let totalBytes = 0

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

  const add = Effect.fnUntraced(function*(path: string, resolved: string, cursor: boolean = false) {
    if (seen.has(resolved)) return
    const text = yield* read(resolved)
    const content = cursor
      ? yield* Effect.try({
        try: () => cursorBody(text),
        catch: (error) => failure(`Invalid Cursor rule ${path}: ${String(error)}`)
      })
      : text
    if (content === undefined || content.trim() === "") return

    const source = paths.relative(root, isWithinWorkspace(paths, root, path) ? path : resolved)
    const part = `## Project instructions from ${JSON.stringify(source)}\n\n${content.trim()}`
    totalBytes += encoder.encode(part).byteLength + (parts.length > 0 ? 2 : 0)
    if (totalBytes > maxTotalBytes) {
      return yield* failure(`Workspace instructions exceed ${maxTotalBytes} bytes at ${source}`)
    }
    seen.add(resolved)
    parts.push(part)
  })

  const directories = [root]
  let parent = root
  for (const segment of paths.relative(root, cwd).split(paths.sep).filter(Boolean)) {
    parent = paths.join(parent, segment)
    directories.push(parent)
  }
  for (const directory of directories) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = paths.join(directory, name)
      const resolved = yield* resolve(path)
      if (resolved === undefined) continue
      yield* add(path, resolved)
      break
    }
  }

  const addCursorRules = Effect.fnUntraced(function*(directory: string): Effect.fn.Return<
    void,
    WorkspaceInstructionsError | PlatformError.PlatformError
  > {
    const resolved = yield* resolve(directory)
    if (resolved === undefined) return
    const entries = yield* fs.readDirectoryEntries(resolved)
    for (const entry of [...entries].sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))) {
      const path = paths.join(directory, entry.name)
      if (entry.type === "Directory") {
        yield* addCursorRules(path)
      } else if (entry.name.endsWith(".mdc") && (entry.type === "File" || entry.type === "SymbolicLink")) {
        const file = yield* resolve(path)
        if (file !== undefined) yield* add(path, file, true)
      }
    }
  })
  yield* addCursorRules(paths.join(root, ".cursor", "rules"))

  for (const instruction of instructions) {
    const path = paths.resolve(root, instruction)
    const resolved = yield* resolve(path)
    if (resolved === undefined) return yield* failure(`Configured instruction file does not exist: ${path}`)
    yield* add(path, resolved)
  }
  return parts.join("\n\n")
})

export const workspaceInstructionsPlugin = (options: WorkspaceInstructionsOptions = {}) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const options = yield* Schema.decodeUnknownEffect(Options)(entry.config === undefined ? {} : entry.config)
    const prompt = yield* SystemPrompt
    const text = yield* loadInstructions(options).pipe(Effect.tapError((error) => Effect.logWarning(error.message)))
    if (text !== "") yield* prompt.register({ name: "workspace-instructions", order: 10, text })
  }).pipe(Plugin.requires([Workspace, SystemPrompt]))
