import { Plugin } from "@etsc/core"
import { bind, type Binding, Environment, EnvironmentError } from "@etsc/environment"
import { localProvider } from "@etsc/environment/local"
import { Effect, Option, type Path, Predicate, Schema } from "effect"

export const BoundEnvironment = Schema.optional(Schema.Literal("bound"))
const Options = Schema.Struct({
  environment: BoundEnvironment,
  cwd: Schema.NonEmptyString,
  root: Schema.optional(Schema.NonEmptyString)
})
export type WorkspaceOptions = typeof Options.Type

export const Workspace = Plugin.service("@etsc/workspace-tools/Workspace")<{
  readonly cwd: string
  readonly root: string
  readonly binding?: Binding
}>()

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()("WorkspaceError", {
  message: Schema.String
}) {}

export const isWithinWorkspace = (paths: Path.Path, root: string, target: string) =>
  Option.isSome(paths.resolveWithin(root, paths.relative(root, target)))

export const workspaceDependencies = (config: unknown) =>
  config === undefined || (Predicate.isObject(config) && config.cwd === undefined) ? [Workspace] as const : [] as const

export const bindingDependencies = (config: unknown) =>
  Predicate.isObject(config) && config.environment === "bound" ? [Environment] as const : [] as const

export const localBinding = Effect.gen(function*() {
  return yield* bind(yield* localProvider, "local")
})

export const accessFor = (binding: Binding) =>
  binding.files.workspace
    ? Effect.succeed(binding.files.workspace)
    : Effect.fail(
      new EnvironmentError({ reason: "Unsupported", message: "Environment lacks workspace file operations" })
    )

export const discoveryFiles = Effect.fnUntraced(function*(binding: Binding) {
  const { readDirectoryEntries } = binding.files
  if (!readDirectoryEntries) {
    return yield* new EnvironmentError({ reason: "Unsupported", message: "Environment lacks typed directory listing" })
  }
  const { realPath } = yield* accessFor(binding)
  return { ...binding.files, realPath, readDirectoryEntries }
})

export const workspacePlugin = (options: WorkspaceOptions) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.effect(Workspace, function*() {
    const options = yield* Schema.decodeUnknownEffect(Options)(entry.config)
    const binding = options.environment === "bound" ? yield* Environment : yield* localBinding
    const fs = binding.files
    const paths = binding.path
    const access = yield* accessFor(binding)
    const workspace = (cwd: string, root: string) =>
      options.environment === "bound" ? { cwd, root, binding } : { cwd, root }
    const directory = Effect.fnUntraced(function*(path: string, field: "cwd" | "root") {
      if (!paths.isAbsolute(path)) return yield* new WorkspaceError({ message: `${field} must be absolute` })
      const resolved = yield* access.realPath(path)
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
      return workspace(cwd, root)
    }

    let candidate = cwd
    while (true) {
      const git = yield* fs.stat(paths.join(candidate, ".git")).pipe(
        Effect.catchIf((error) => error._tag === "PlatformError" && error.reason._tag === "NotFound", () => Effect.void)
      )
      if (git?.type === "Directory" || git?.type === "File") return workspace(cwd, candidate)
      const parent = paths.dirname(candidate)
      if (parent === candidate) return workspace(cwd, cwd)
      candidate = parent
    }
  }).pipe(Plugin.requires(bindingDependencies(entry.config)))
