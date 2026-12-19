import { expect, test } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { layer } from "../../packages/loader/src/Live.ts"
import { makeReaderWith } from "../../packages/workspace-tools/src/read/FileReader.ts"
import { makeRipgrepWith } from "../../packages/workspace-tools/src/search/Ripgrep.ts"

const fixture = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cwd = yield* fs.makeTempDirectoryScoped()
  const target = yield* fs.makeTempDirectoryScoped()
  const name = "note.txt"
  const logical = path.join(cwd, name)
  const physical = path.join(target, name)
  yield* fs.writeFileString(logical, "host\n")
  yield* fs.writeFileString(physical, "target needle\nsecond\n")
  const translate = (input: string) => {
    if (input === logical) return physical
    if (input === cwd) return target
    throw new Error(`Unexpected path: ${input}`)
  }
  const files = {
    stat: (input: string) => fs.stat(translate(input)),
    open: (input: string) =>
      fs.open(translate(input)).pipe(Effect.map((file) => ({ stat: file.stat, read: file.read.bind(file) })))
  }
  return { cwd, name, logical, translate, path, files }
})

test("read uses a scoped read-only handle without a process service", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const env = yield* fixture.pipe(Effect.provide(layer))
      const reader = yield* makeReaderWith({ cwd: env.cwd, maxLines: 1 }, env)
      const page = yield* reader.read({ path: env.name })
      expect(page.path).toBe(env.logical)
      expect(page.content).toBe("target needle\n")
      expect(page.continuation).toEqual({ kind: "next", offset: 2 })
    }))
  ))

test.skipIf(!Bun.which("rg"))(
  "rg uses the selected spawner and returns paths readable by the same environment",
  () =>
    Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const env = yield* fixture
        const host = yield* ChildProcessSpawner.ChildProcessSpawner
        const spawner = ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand" || command.options.cwd !== env.cwd) {
            return Effect.die("Expected a direct rg command in the logical workspace")
          }
          expect(command.command).toBe("rg")
          expect(command.args.slice(-3)).toEqual(["--", "target needle", "."])
          return host.spawn(ChildProcess.make(command.command, command.args, {
            ...command.options,
            cwd: env.translate(command.options.cwd)
          }))
        })
        const rg = yield* makeRipgrepWith({ cwd: env.cwd, timeoutMs: 5000 }, { ...env, spawner })
        const result = yield* rg.search({ pattern: "target needle", literal: true, limit: 5, maxOutputBytes: 2048 })
        expect(result.matches).toEqual([{ path: env.logical, line: 1, text: "target needle" }])
        const reader = yield* makeReaderWith({ cwd: env.cwd }, env)
        const page = yield* reader.read({ path: result.matches[0]!.path })
        expect(page.content).toBe("target needle\nsecond\n")
      })).pipe(Effect.provide(layer))
    )
)
