import type { OperationError } from "@etsc/environment"
import { Effect } from "effect"
import { failure, makeInstructionReader, type WorkspaceInstructionsError } from "./InstructionReader.ts"
import { applicableRule, type RuleFormat } from "./InstructionRules.ts"
import type { WorkspaceInstructionsOptions } from "./Instructions.ts"
import { discoveryFiles, isWithinWorkspace, localBinding, Workspace } from "./Workspace.ts"

export const makeInstructionResolver = Effect.fnUntraced(function*(options: WorkspaceInstructionsOptions) {
  const workspace = yield* Workspace
  const { cwd, root } = workspace
  const binding = workspace.binding ?? (yield* localBinding)
  const fs = yield* discoveryFiles(binding)
  const paths = binding.path
  const { instructions = [], maxFileBytes = 16 * 1024, maxTotalBytes = 64 * 1024 } = options
  const { resolve, read } = makeInstructionReader(root, maxFileBytes, paths, fs)
  const encoder = new TextEncoder()
  const relative = (path: string) => paths.relative(root, path).split(paths.sep).join("/")

  return Effect.fnUntraced(function*(files?: ReadonlySet<string>) {
    const targets = new Set<string>()
    const directories = new Set([root])
    const addChain = (directory: string) => {
      let parent = root
      for (const segment of paths.relative(root, directory).split(paths.sep).filter(Boolean)) {
        parent = paths.join(parent, segment)
        directories.add(parent)
      }
    }
    addChain(cwd)
    const baseline = new Set(directories)
    const resolvedFiles = yield* Effect.forEach(files ?? [], (file) =>
      paths.isAbsolute(file) ?
        fs.realPath(file).pipe(
          Effect.catchIf(
            (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
            () => Effect.void
          )
        ) :
        Effect.void, { concurrency: 8 })
    for (const target of resolvedFiles) {
      if (!target || !isWithinWorkspace(paths, root, target)) continue
      targets.add(relative(target))
      addChain(paths.dirname(target))
    }

    const parts = new Map<string, string>()
    const seen = new Set<string>()
    let totalBytes = 0
    const add = Effect.fnUntraced(function*(path: string, resolved: string, format?: RuleFormat, scope = "") {
      if (seen.has(resolved)) return
      const text = yield* read(resolved)
      const content = format === undefined ? text : yield* Effect.try({
        try: () => applicableRule(text, format, targets),
        catch: (error) => failure(`Invalid ${format} rule ${path}: ${String(error)}`)
      })
      if (content === undefined || content.trim() === "") return
      const source = relative(isWithinWorkspace(paths, root, path) ? path : resolved)
      const part = `## Project instructions from ${JSON.stringify(source)}\n\n${scope}${content.trim()}`
      const bytes = encoder.encode(part).byteLength + (parts.size > 0 ? 2 : 0)
      if (totalBytes + bytes > maxTotalBytes) {
        if (files !== undefined) {
          return yield* Effect.logWarning(`Skipping ${source}: workspace instructions exceed ${maxTotalBytes} bytes`)
        }
        return yield* failure(`Workspace instructions exceed ${maxTotalBytes} bytes at ${source}`)
      }
      totalBytes += bytes
      seen.add(resolved)
      parts.set(source, part)
    })

    const addDirectory = Effect.fnUntraced(function*(directory: string) {
      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        const path = paths.join(directory, name)
        const resolved = yield* resolve(path)
        if (resolved === undefined) continue
        const scope = baseline.has(directory) ? "" : `Applies under ${JSON.stringify(relative(directory))}.\n\n`
        yield* add(path, resolved, undefined, scope)
        break
      }
    })
    for (const directory of baseline) yield* addDirectory(directory)

    const addRules = Effect.fnUntraced(function*(directory: string, format: RuleFormat): Effect.fn.Return<
      void,
      WorkspaceInstructionsError | OperationError
    > {
      const resolved = yield* resolve(directory)
      if (resolved === undefined) return
      const extension = format === "cursor" ? ".mdc" : ".md"
      const entries = yield* fs.readDirectoryEntries(resolved)
      for (const entry of [...entries].sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))) {
        const path = paths.join(directory, entry.name)
        if (entry.type === "Directory") {
          yield* addRules(path, format)
        } else if (entry.name.endsWith(extension) && (entry.type === "File" || entry.type === "SymbolicLink")) {
          const file = yield* resolve(path)
          if (file !== undefined) yield* add(path, file, format)
        }
      }
    })
    yield* addRules(paths.join(root, ".cursor", "rules"), "cursor")
    yield* addRules(paths.join(root, ".claude", "rules"), "claude")

    for (const instruction of instructions) {
      const path = paths.resolve(root, instruction)
      const resolved = yield* resolve(path)
      if (resolved !== undefined) yield* add(path, resolved)
      else if (files === undefined) return yield* failure(`Configured instruction file does not exist: ${path}`)
    }
    for (const directory of directories) {
      if (!baseline.has(directory)) yield* addDirectory(directory)
    }
    return parts
  })
})
