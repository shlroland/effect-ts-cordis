import { ToolError, type ToolEvents, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { App, Events, Instance, Plugin } from "@etsc/core"
import { workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, FileSystem } from "effect"
import { layer } from "../../packages/loader/src/Live.ts"
import { FileReader } from "../../packages/workspace-tools/src/read/FileReader.ts"

test("read pages real UTF-8 files through Tools and enforces byte, line and input limits", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${cwd}/text`, "你好\r\nsecond\nthird")
      const graph = workspaceToolsPlugin({ cwd, maxLines: 2, maxBytes: 50 }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      expect(yield* tools.execute("read", { path: "text" })).toEqual({
        path: `${cwd}/text`,
        content: "你好\r\nsecond\n",
        range: { startLine: 1, endLine: 2 },
        continuation: { kind: "next", offset: 3 }
      })
      expect(yield* tools.execute("read", { path: `${cwd}/text`, offset: 3 })).toEqual({
        path: `${cwd}/text`,
        content: "third",
        range: { startLine: 3, endLine: 3 },
        continuation: { kind: "end" }
      })
      for (const input of [{ path: "text", offset: 0 }, { path: "text", limit: -1 }, { path: "text", offset: 1.5 }]) {
        expect((yield* Effect.flip(tools.execute("read", input))).message).toContain("Invalid input")
      }
      yield* fs.writeFileString(`${cwd}/empty`, "")
      expect(yield* tools.execute("read", { path: "empty" })).toEqual({
        path: `${cwd}/empty`,
        content: "",
        range: null,
        continuation: { kind: "end" }
      })
      expect((yield* Effect.flip(tools.execute("read", { path: "text", offset: 9 }))).message).toContain("beyond end")
      expect((yield* Effect.flip(tools.execute("read", { path: "missing" }))).message).toContain("missing")
      expect((yield* Effect.flip(tools.execute("read", { path: cwd }))).message).toContain("regular text file")
      yield* fs.writeFileString(`${cwd}/long`, "x".repeat(51))
      expect((yield* Effect.flip(tools.execute("read", { path: "long" }))).message).toContain("line 1 exceeds 50 bytes")
      yield* fs.writeFile(`${cwd}/binary`, new Uint8Array([0]))
      expect((yield* Effect.flip(tools.execute("read", { path: "binary" }))).message).toContain("binary")
      yield* fs.writeFile(`${cwd}/invalid`, new Uint8Array([255]))
      expect((yield* Effect.flip(tools.execute("read", { path: "invalid" }))).message).toContain("UTF-8")
      yield* fs.writeFileString(`${cwd}/boundary`, "a".repeat(8191) + "你\nlast\n")
      expect(yield* tools.execute("read", { path: "boundary", offset: 2 })).toEqual({
        path: `${cwd}/boundary`,
        content: "last\n",
        range: { startLine: 2, endLine: 2 },
        continuation: { kind: "end" }
      })
      yield* fs.writeFileString(`${cwd}/bytes`, "a".repeat(30) + "\n" + "b".repeat(30))
      expect(yield* tools.execute("read", { path: "bytes" })).toEqual({
        path: `${cwd}/bytes`,
        content: "a".repeat(30) + "\n",
        range: { startLine: 1, endLine: 1 },
        continuation: { kind: "next", offset: 2 }
      })
      const events = Events.typed<ToolEvents>(launched.events)
      yield* Effect.scoped(Effect.gen(function*() {
        yield* events.on("etsc/tools/pre-execute", () => Effect.fail(new ToolError({ message: "Denied" })))
        expect((yield* Effect.flip(tools.execute("read", { path: "text" }))).message).toBe("Denied")
      }))
      yield* Instance.dispose(launched.root)
      expect(yield* tools.list).toEqual([])
    })).pipe(Effect.provide(layer))
  ))

test("interrupting a pending read closes the actual file handle", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${cwd}/text`, "hello")
      const opened = yield* Deferred.make<FileSystem.File>()
      const tracked = {
        ...fs,
        open: (...args: Parameters<typeof fs.open>) =>
          fs.open(...args).pipe(
            Effect.map((file) => ({
              ...file,
              stat: file.stat,
              read: () => Deferred.succeed(opened, file).pipe(Effect.andThen(Effect.never))
            }))
          )
      }
      const reading = yield* Effect.forkScoped(FileReader.pipe(
        Effect.flatMap((reader) => reader.read({ path: "text" })),
        Effect.provide(FileReader.layer({ cwd })),
        Effect.provideService(FileSystem.FileSystem, tracked)
      ))
      const handle = yield* Deferred.await(opened).pipe(Effect.timeout("1 second"))
      yield* Fiber.interrupt(reading).pipe(Effect.timeout("1 second"))
      expect((yield* Effect.flip(handle.read(new Uint8Array(1))))._tag).toBe("PlatformError")
    })).pipe(Effect.provide(layer))
  ))
