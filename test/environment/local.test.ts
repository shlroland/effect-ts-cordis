import { boot } from "@etsc/app-boot"
import { App, Instance } from "@etsc/core"
import { Environment, environmentPlugin } from "@etsc/environment"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Stream } from "effect"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"

test("Local reads scoped files, lists typed entries and preserves both process output modes", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const app = yield* App.launch(environmentPlugin({ required: ["merged", "split"] }))
      const env = yield* app.registry.get(Environment)
      const path = env.path.join(cwd, "a b")
      yield* fs.writeFileString(path, "target")
      const reader = yield* env.files.open(path)
      const bytes = new Uint8Array(6)
      expect(yield* reader.read(bytes)).toBe(6)
      expect(new TextDecoder().decode(bytes)).toBe("target")
      const link = env.path.join(cwd, "link")
      yield* fs.symlink(path, link)
      expect(yield* env.files.readDirectoryEntries!(cwd)).toEqual(expect.arrayContaining([
        { name: "a b", type: "File" },
        { name: "link", type: "SymbolicLink" }
      ]))
      expect(yield* Effect.isFailure(env.files.openNoFollow!(link))).toBe(true)
      const regular = yield* env.files.openNoFollow!(path)
      expect((yield* regular.stat).type).toBe("File")
      const args = ["-c", "cat \"$1\" && printf tail >&2; exit 7", "test", "a b"]
      const command = { command: "/bin/sh", args, cwd }
      const first = yield* env.spawn({ ...command, output: "merged" })
      if (first.output.mode !== "merged") return yield* Effect.die("wrong mode")
      const [code, text] = yield* Effect.all([
        first.exitCode,
        first.output.all.pipe(Stream.decodeText(), Stream.mkString)
      ], { concurrency: "unbounded" })
      expect(code).toBe(7)
      expect(text).toContain("target")
      expect(text).toContain("tail")
      const second = yield* env.spawn({ ...command, output: "split" })
      if (second.output.mode !== "split") return yield* Effect.die("wrong mode")
      expect(second.operationId).not.toBe(first.operationId)
      expect(
        yield* Effect.all([
          second.exitCode,
          second.output.stdout.pipe(Stream.decodeText(), Stream.mkString),
          second.output.stderr.pipe(Stream.decodeText(), Stream.mkString)
        ], { concurrency: "unbounded" })
      ).toEqual([7, "target", "tail"])
      yield* Instance.dispose(app.root)
      expect((yield* Effect.flip(env.files.stat(path))).reason).toBe("Unavailable")
      expect((yield* Effect.flip(env.files.readDirectoryEntries!(cwd))).reason).toBe("Unavailable")
    })).pipe(Effect.provide(layer))
  ))

test("a profile loads the Local environment", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const profileDir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(join(profileDir, "package.json"), "{}")
      yield* fs.writeFileString(
        join(profileDir, "profile.toml"),
        `
[[plugins]]
id = "environment"
name = "@etsc/environment"
config = { required = ["split"] }
`
      )
      const { launched } = yield* boot({
        profileDir,
        installAnchor: join(import.meta.dir, "../../packages/environment/package.json")
      })
      const env = yield* launched.registry.get(Environment)
      expect(env.id).toBe("local")
      expect(env.modes).toContain("split")
    })).pipe(Effect.provide(layer))
  ))

test("a missing external provider in a profile never exposes Local", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const profileDir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(join(profileDir, "package.json"), "{}")
      yield* fs.writeFileString(
        join(profileDir, "profile.toml"),
        `
[[plugins]]
id = "environment"
name = "@etsc/environment"
config = { provider = "external", id = "cloud" }
`
      )
      const { launched } = yield* boot({
        profileDir,
        installAnchor: join(import.meta.dir, "../../packages/environment/package.json")
      })
      expect(yield* Effect.isFailure(launched.registry.get(Environment))).toBe(true)
    })).pipe(Effect.provide(layer))
  ))

test("Local cancellation is repeatable and signal termination does not become a successful exit", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const app = yield* App.launch(environmentPlugin())
      const env = yield* app.registry.get(Environment)
      const child = yield* env.spawn({ command: "/bin/sh", args: ["-c", "exec sleep 30"], cwd: "/", output: "split" })
      yield* child.cancel
      yield* child.cancel
      expect(yield* Effect.isFailure(child.exitCode)).toBe(true)
    })).pipe(Effect.provide(layer))
  ))
