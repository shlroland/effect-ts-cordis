import { ToolError, type ToolPermission } from "@etsc/agent-runtime"
import { type Binding, Environment } from "@etsc/environment"
import { Effect } from "effect"
import { accessFor, isWithinWorkspace, localBinding, Workspace, WorkspaceError } from "./Workspace.ts"

export const environmentUnavailable = (binding: Binding) =>
  binding.awaitClosed.pipe(Effect.andThen(Effect.fail(new ToolError({ message: "Environment binding closed" }))))

export const makeWorkspacePermission = Effect.fnUntraced(
  function*(options: { readonly cwd?: string | undefined; readonly environment?: "bound" | undefined }) {
    const workspace = options.cwd === undefined ? yield* Workspace : undefined
    const explicit = options.environment === "bound" ? yield* Environment : undefined
    if (explicit && workspace && workspace.binding !== explicit) {
      return yield* new WorkspaceError({ message: "Tools and Workspace must use the same environment" })
    }
    const binding = explicit ?? workspace?.binding ?? (yield* localBinding)
    return yield* permissions(binding, workspace?.cwd ?? options.cwd!, workspace?.root)
  }
)

const permissions = Effect.fnUntraced(
  function*(binding: Binding, cwd: string, workspaceRoot: string | undefined) {
    const fs = yield* accessFor(binding)
    const paths = binding.path
    const identity = { bindingId: binding.bindingId }
    const unavailable = environmentUnavailable(binding)
    const root = workspaceRoot ?? (yield* fs.realPath(cwd).pipe(
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.succeed(cwd)
      )
    ))

    // Resolve the deepest existing ancestor, including symlinked parents of new files.
    const canonical = Effect.fnUntraced(function*(path: string) {
      let current = path
      while (true) {
        const info = yield* fs.lstat(current).pipe(
          Effect.catchIf(
            (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
            () => Effect.void
          )
        )
        const parent = paths.dirname(current)
        if (info || parent === current) {
          return paths.resolve(yield* fs.realPath(current), paths.relative(current, path))
        }
        current = parent
      }
    })
    const resolve = (path: string) =>
      canonical(paths.resolve(cwd, path)).pipe(
        Effect.map((resource) => ({
          ...identity,
          resource,
          additional: isWithinWorkspace(paths, root, resource)
            ? []
            : [{ action: "external_directory", resource, ...identity }]
        })),
        Effect.mapError((error) => new ToolError({ message: `Cannot resolve permission target: ${error.message}` }))
      )

    return {
      binding,
      access: fs,
      cwd,
      file: (action: "read" | "edit" | "search") => ({
        action,
        unavailable,
        resolve: ({ path }: { readonly path?: string | undefined }) => resolve(path ?? ".")
      }),
      shell: {
        action: "shell",
        unavailable,
        resolve: ({ command }: { readonly command: string }) =>
          resolve(".").pipe(
            Effect.map(({ resource, additional }) => ({ ...identity, resource: command, cwd: resource, additional }))
          )
      }
    }
  }
)

export type FilePermission = ToolPermission<{ readonly path: string }>
