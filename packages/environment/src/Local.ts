import { Effect, FileSystem, Option, Path } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { Driver, Provider } from "./Environment.ts"
import { localWorkspace } from "./LocalWorkspace.ts"

export const localProvider = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
  const open = (target: string, noFollow: boolean) =>
    fs.open(target, { noFollow }).pipe(Effect.map((file) => ({
      stat: file.stat,
      read: (buffer: Uint8Array) => file.read(buffer)
    })))
  const files: Driver["files"] = {
    workspace: yield* localWorkspace(fs, path),
    stat: (target) => fs.stat(target),
    open: (target) => open(target, false),
    openNoFollow: (target) => open(target, true),
    readDirectoryEntries: (target) => fs.readDirectoryEntries(target)
  }
  const spawner: Driver["spawner"] = Option.isNone(host) ? undefined : {
    modes: ["merged", "split"],
    spawn: Effect.fnUntraced(function*(request) {
      const child = yield* host.value.spawn(ChildProcess.make(request.command, request.args, {
        cwd: request.cwd,
        stdin: "ignore",
        forceKillAfter: "1 second"
      }))
      const cancel = Effect.gen(function*() {
        if (yield* child.isRunning) yield* child.kill()
      })
      return {
        output: request.output === "merged"
          ? { mode: "merged" as const, all: child.all }
          : { mode: "split" as const, stdout: child.stdout, stderr: child.stderr },
        exitCode: child.exitCode,
        cancel
      }
    })
  }
  const driver: Driver = { path, files, sharesHostPaths: true, ...(spawner ? { spawner } : {}) }
  return { acquire: () => Effect.succeed(driver) } satisfies Provider
})
