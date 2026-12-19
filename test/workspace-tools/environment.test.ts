import { bind } from "@etsc/environment"
import { localProvider } from "@etsc/environment/local"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { layer } from "../../packages/loader/src/Live.ts"
import { makeReaderWith } from "../../packages/workspace-tools/src/read/FileReader.ts"
import { makeRipgrepWith } from "../../packages/workspace-tools/src/search/Ripgrep.ts"
import { makeShellRunner } from "../../packages/workspace-tools/src/shell/ShellRunner.ts"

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
        const local = yield* (yield* localProvider).acquire()
        const binding = yield* bind({
          acquire: () =>
            Effect.succeed({
              files: env.files,
              path: env.path,
              spawner: {
                modes: ["split"],
                spawn: (command, id) => {
                  expect(command.cwd).toBe(env.cwd)
                  expect(command.command).toBe("rg")
                  expect(command.args.slice(-3)).toEqual(["--", "target needle", "."])
                  return local.spawner!.spawn({ ...command, cwd: env.translate(command.cwd) }, id)
                }
              }
            })
        }, "test")
        const rg = yield* makeRipgrepWith({ cwd: env.cwd, timeoutMs: 5000 }, binding)
        const result = yield* rg.search({ pattern: "target needle", literal: true, limit: 5, maxOutputBytes: 2048 })
        expect(result.matches).toEqual([{ path: env.logical, line: 1, text: "target needle" }])
        const reader = yield* makeReaderWith({ cwd: env.cwd }, env)
        const page = yield* reader.read({ path: result.matches[0]!.path })
        expect(page.content).toBe("target needle\nsecond\n")
      })).pipe(Effect.provide(layer))
    )
)

test("file-only bindings reject both process tools before execution", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { cwd, files, path } = yield* fixture
      const binding = yield* bind({ acquire: () => Effect.succeed({ files, path }) }, "files")
      expect((yield* Effect.flip(makeShellRunner({ cwd }, binding))).message).toContain("merged")
      expect((yield* Effect.flip(makeRipgrepWith({ cwd, timeoutMs: 5000 }, binding))).message).toContain("split")
    })).pipe(Effect.provide(layer))
  ))
