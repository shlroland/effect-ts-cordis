import { ToolError, type ToolEvents, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { App, Events, Plugin } from "@etsc/core"
import { plugin, workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, FileSystem } from "effect"
import { layer } from "../../packages/loader/src/Live.ts"

test("write creates parent directories, then completely replaces files through Tools", () =>
  Effect.runPromise(Effect.scoped(
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const graph = workspaceToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      const path = `${cwd}/nested/text`

      expect(yield* tools.execute("write", { path: "nested/text", content: "你好\r\n" })).toEqual({
        path,
        bytesWritten: 8
      })
      expect(yield* tools.execute("read", { path })).toMatchObject({ content: "你好\r\n" })
      yield* fs.chmod(path, 0o740)
      const originalMode = (yield* fs.stat(path)).mode
      yield* fs.link(path, `${cwd}/previous`)
      expect(yield* tools.execute("write", { path, content: "" })).toEqual({ path, bytesWritten: 0 })
      expect(yield* fs.readFileString(path)).toBe("")
      expect(yield* fs.readFileString(`${cwd}/previous`)).toBe("你好\r\n")
      expect((yield* fs.stat(path)).mode).toBe(originalMode)

      yield* fs.symlink(path, `${cwd}/alias`)
      yield* Effect.flip(tools.execute("write", { path: "alias", content: "wrong" }))
      expect((yield* fs.lstat(`${cwd}/alias`)).type).toBe("SymbolicLink")
      expect(yield* fs.readFileString(path)).toBe("")
      expect(yield* fs.readDirectory(`${cwd}/nested`)).toEqual(["text"])
    }).pipe(Effect.provide(layer))
  )))

test("denied writes leave existing files and missing parent directories alone", () =>
  Effect.runPromise(Effect.scoped(
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const path = `${cwd}/existing`
      yield* fs.writeFileString(path, "before")
      const launched = yield* App.launch(plugin({ config: { cwd } }).pipe(Plugin.provide(toolsPlugin())))
      const tools = yield* launched.registry.get(Tools)
      const events = Events.typed<ToolEvents>(launched.events)
      yield* events.on("etsc/tools/pre-execute", () => Effect.fail(new ToolError({ message: "Denied" })))

      for (const path of ["existing", "nested/new"]) {
        expect((yield* Effect.flip(tools.execute("write", { path, content: "after" }))).message).toBe("Denied")
      }
      expect(yield* fs.readFileString(path)).toBe("before")
      expect(yield* fs.readDirectory(cwd)).toEqual(["existing"])
    }).pipe(Effect.provide(layer))
  )))

test("a failed or cancelled write leaves the original file intact and cleans up staging", () =>
  Effect.runPromise(Effect.scoped(
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const path = `${cwd}/existing`
      yield* fs.writeFileString(path, "before")
      const staged = yield* Deferred.make<void>()
      let waitForCancellation = false
      const restricted = {
        ...fs,
        rename: (source: string, destination: string) => fs.rename(source, `${destination}/child`),
        chmod: (target: string, mode: number) =>
          waitForCancellation
            ? Deferred.succeed(staged, undefined).pipe(Effect.andThen(Effect.never))
            : fs.chmod(target, mode)
      }
      const graph = workspaceToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph).pipe(Effect.provideService(FileSystem.FileSystem, restricted))
      const tools = yield* launched.registry.get(Tools)

      expect((yield* Effect.flip(tools.execute("write", { path, content: "after" }))).message).toContain(path)
      expect(yield* fs.readFileString(path)).toBe("before")
      expect(yield* fs.readDirectory(cwd)).toEqual(["existing"])

      waitForCancellation = true
      const writing = yield* Effect.forkScoped(tools.execute("write", { path, content: "after" }))
      yield* Deferred.await(staged)
      yield* Fiber.interrupt(writing)
      expect(yield* fs.readFileString(path)).toBe("before")
      expect(yield* fs.readDirectory(cwd)).toEqual(["existing"])
    }).pipe(Effect.provide(layer), Effect.timeout("3 seconds"))
  )))
