import type { EnvironmentError, Files, WorkspaceAccess } from "@etsc/environment"
import { Effect, type Path, Result } from "effect"
import { Buffer } from "node:buffer"

const priority = (name: string) => ["references", "scripts", "assets"].indexOf(name) + 1 || 4

export function makeSkillResources(
  paths: Path.Path,
  fs: Pick<WorkspaceAccess, "realPath"> & Required<Pick<Files, "readDirectoryEntries">>
) {
  return Effect.fnUntraced(function*(baseDir: string) {
    const files: Array<string> = []
    let bytes = 0
    let checked = 0
    let filesTruncated = false
    const visit = Effect.fnUntraced(
      function*(directory: string, depth: number): Effect.fn.Return<void, EnvironmentError> {
        const result = yield* Effect.result(Effect.gen(function*() {
          if ((yield* fs.realPath(directory)) !== directory) return
          return yield* fs.readDirectoryEntries(directory)
        }))
        if (Result.isFailure(result) && result.failure._tag === "EnvironmentError") return yield* result.failure
        if (Result.isFailure(result) || !result.success) {
          filesTruncated = true
          return
        }
        const entries = result.success.toSorted((a, b) =>
          priority(a.name) - priority(b.name) || (a.name < b.name ? -1 : Number(a.name > b.name))
        )
        for (const entry of entries) {
          if (++checked > 128 || files.length === 10) {
            filesTruncated = true
            return
          }
          if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "SKILL.md") continue
          const path = paths.join(directory, entry.name)
          if (entry.type === "Directory") {
            if (depth < 3) yield* visit(path, depth + 1)
            else filesTruncated = true
          } else if (entry.type === "File") {
            const relative = paths.relative(baseDir, path)
            const size = Buffer.byteLength(relative)
            if (bytes + size > 2048) {
              filesTruncated = true
              continue
            }
            bytes += size
            files.push(relative)
          }
        }
      }
    )
    yield* visit(baseDir, 0)
    return { files, filesTruncated }
  })
}
