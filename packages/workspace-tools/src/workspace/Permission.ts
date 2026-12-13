import { ToolError, type ToolPermission } from "@etsc/agent-runtime"
import { Effect, FileSystem, Path } from "effect"
import { isWithinWorkspace, Workspace } from "./Workspace.ts"

export const makeWorkspacePermission = Effect.fnUntraced(function*(configuredCwd?: string) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const workspace = configuredCwd === undefined ? yield* Workspace : undefined
  const cwd = workspace?.cwd ?? configuredCwd!
  const root = workspace?.root ?? (yield* fs.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd)))

  // Resolve the deepest existing ancestor, including symlinked parents of new files.
  const canonical = Effect.fnUntraced(function*(path: string) {
    let current = path
    while (true) {
      const info = yield* fs.lstat(current).pipe(
        Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.void)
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
        resource,
        additional: isWithinWorkspace(paths, root, resource) ? [] : [{ action: "external_directory", resource }]
      })),
      Effect.mapError((error) => new ToolError({ message: `Cannot resolve permission target: ${error.message}` }))
    )

  return {
    cwd,
    file: (action: "read" | "edit" | "search") => ({
      action,
      resolve: ({ path }: { readonly path?: string | undefined }) => resolve(path ?? ".")
    }),
    shell: {
      action: "shell",
      resolve: ({ command }: { readonly command: string }) =>
        resolve(".").pipe(Effect.map(({ resource, additional }) => ({ resource: command, cwd: resource, additional })))
    }
  }
})

export type FilePermission = ToolPermission<{ readonly path: string }>
