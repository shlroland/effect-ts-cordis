import { Plugin } from "@etsc/core"
import { Effect, FileSystem, Option, Path, Predicate, Schema } from "effect"

const Options = Schema.Struct({ cwd: Schema.NonEmptyString, root: Schema.optional(Schema.NonEmptyString) })
export type WorkspaceOptions = typeof Options.Type

export const Workspace = Plugin.service("@etsc/workspace-tools/Workspace")<{
  readonly cwd: string
  readonly root: string
}>()

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()("WorkspaceError", {
  message: Schema.String
}) {}

export const isWithinWorkspace = (paths: Path.Path, root: string, target: string) =>
  Option.isSome(paths.resolveWithin(root, paths.relative(root, target)))

export const workspaceDependencies = (config: unknown) =>
  config === undefined || (Predicate.isObject(config) && config.cwd === undefined) ? [Workspace] as const : [] as const

export const workspacePlugin = (options: WorkspaceOptions) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.effect(Workspace, function*() {
    const options = yield* Schema.decodeUnknownEffect(Options)(entry.config)
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const directory = Effect.fnUntraced(function*(path: string, field: "cwd" | "root") {
      if (!paths.isAbsolute(path)) return yield* new WorkspaceError({ message: `${field} must be absolute` })
      const resolved = yield* fs.realPath(path)
      if ((yield* fs.stat(resolved)).type !== "Directory") {
        return yield* new WorkspaceError({ message: `${field} must be a directory: ${path}` })
      }
      return resolved
    })

    const cwd = yield* directory(options.cwd, "cwd")
    if (options.root !== undefined) {
      const root = yield* directory(options.root, "root")
      if (!isWithinWorkspace(paths, root, cwd)) {
        return yield* new WorkspaceError({ message: `Workspace cwd ${cwd} must be within root ${root}` })
      }
      return { cwd, root }
    }

    let candidate = cwd
    while (true) {
      const git = yield* fs.stat(paths.join(candidate, ".git")).pipe(
        Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.void)
      )
      if (git?.type === "Directory" || git?.type === "File") return { cwd, root: candidate }
      const parent = paths.dirname(candidate)
      if (parent === candidate) return { cwd, root: cwd }
      candidate = parent
    }
  })
