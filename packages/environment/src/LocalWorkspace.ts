import { Effect, type FileSystem, type Path, Semaphore } from "effect"
import { EnvironmentError, type Replacement, type WorkspaceAccess } from "./Environment.ts"

export const localWorkspace = Effect.fnUntraced(function*(fs: FileSystem.FileSystem, paths: Path.Path) {
  const commits = yield* Semaphore.make(1)
  const inspect = Effect.fnUntraced(function*(path: string) {
    const info = yield* fs.lstat(path).pipe(
      Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.void)
    )
    if (info && info.type !== "File") {
      return yield* new EnvironmentError({ reason: "InvalidTarget", message: "expected a regular file" })
    }
    return info
  })
  const snapshot = Effect.fnUntraced(function*(path: string) {
    if (!(yield* inspect(path))) {
      return yield* new EnvironmentError({ reason: "InvalidTarget", message: "file does not exist" })
    }
    return yield* fs.readFile(path)
  })
  const commit = Effect.fnUntraced(
    function*({ path, bytes, expected }: Replacement) {
      const target = yield* inspect(path)
      const directory = paths.dirname(path)
      if (!expected) yield* fs.makeDirectory(directory, { recursive: true })
      const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".etsc-write-" })
      const temporaryPath = paths.join(staging, "content")
      yield* fs.writeFile(temporaryPath, bytes).pipe(Effect.uninterruptible)
      if (target) yield* fs.chmod(temporaryPath, target.mode & 0o777)
      const latest = yield* inspect(path)
      if (expected !== undefined) {
        const actual = latest ? yield* fs.readFile(path) : undefined
        if (!actual || actual.length !== expected.length || !actual.every((byte, i) => byte === expected[i])) {
          return yield* new EnvironmentError({ reason: "Conflict", message: "file changed during edit; read it again" })
        }
      }
      yield* fs.rename(temporaryPath, path).pipe(Effect.uninterruptible)
    },
    Effect.scoped,
    commits.withPermit
  )
  return {
    realPath: (path) => fs.realPath(path),
    lstat: (path) => fs.lstat(path),
    snapshot,
    commit
  } satisfies WorkspaceAccess
})
