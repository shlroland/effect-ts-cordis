import { ToolError, type ToolEvents, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { App, Events, Plugin } from "@etsc/core"
import { workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { layer } from "../../packages/loader/src/Live.ts"

test("edit replaces an exact match and concurrent edits see each other's changes", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const graph = workspaceToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      const path = `${cwd}/text`
      yield* tools.execute("write", { path, content: "\uFEFFhello\r\n你好!\n" })

      const results = yield* Effect.all([
        tools.execute("edit", { path: "text", oldText: "hello\r\n", newText: "$&\r\n" }),
        tools.execute("edit", { path, oldText: "!", newText: "" })
      ], { concurrency: "unbounded" })

      expect(results).toEqual([expect.objectContaining({ path }), expect.objectContaining({ path })])
      expect(yield* tools.execute("read", { path })).toMatchObject({ content: "\uFEFF$&\r\n你好\n" })
      expect(yield* fs.readDirectory(cwd)).toEqual(["text"])
    })).pipe(Effect.provide(layer))
  ))

test("edit rejects missing or ambiguous matches and respects approval", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const graph = workspaceToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      const path = `${cwd}/text`
      yield* fs.writeFileString(path, "aaa")
      const edit = (oldText: string) => tools.execute("edit", { path, oldText, newText: "x" })

      expect((yield* Effect.flip(edit("missing"))).message).toContain("not found")
      expect((yield* Effect.flip(edit("aa"))).message).toContain("more than once")
      expect((yield* Effect.flip(edit(""))).message).toContain("Invalid input")
      expect((yield* Effect.flip(tools.execute("edit", { path: "missing", oldText: "aaa", newText: "x" }))).message)
        .toContain("file does not exist")
      yield* Events.typed<ToolEvents>(launched.events).on(
        "etsc/tools/pre-execute",
        () => Effect.fail(new ToolError({ message: "Denied" }))
      )
      expect((yield* Effect.flip(edit("aaa"))).message).toBe("Denied")
      expect(yield* fs.readFileString(path)).toBe("aaa")
      expect(yield* fs.readDirectory(cwd)).toEqual(["text"])
    })).pipe(Effect.provide(layer))
  ))

test("edit applies a batch with Pi-style matching and preserves untouched lines", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const graph = workspaceToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      const path = `${cwd}/text`
      yield* fs.writeFileString(path, "\uFEFFconst first = “one”   \r\n  // untouched —  \nconst second = 2\r\n")

      yield* tools.execute("edit", {
        path,
        edits: [
          { oldText: "const second = 2\n", newText: "const second = 3\n" },
          { oldText: "const first = \"one\"", newText: "const first = \"updated\"" }
        ]
      })
      expect(yield* tools.execute("read", { path })).toMatchObject({
        content: "\uFEFFconst first = \"updated\"\r\n  // untouched —  \nconst second = 3\r\n"
      })
    })).pipe(Effect.provide(layer))
  ))

test("edit validates every replacement against the original file before publishing", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const graph = workspaceToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      const path = `${cwd}/text`
      const original = "alpha beta\r\nsecond\r\n"
      yield* fs.writeFileString(path, original)

      const overlapping = yield* Effect.flip(tools.execute("edit", {
        path,
        edits: [{ oldText: "alpha beta", newText: "gamma" }, { oldText: "beta", newText: "delta" }]
      }))
      expect(overlapping.message).toContain("overlap")
      const dependent = yield* Effect.flip(tools.execute("edit", {
        path,
        edits: [{ oldText: "alpha", newText: "gamma" }, { oldText: "gamma", newText: "delta" }]
      }))
      expect(dependent.message).toContain("edits[1].oldText was not found")
      const unchanged = yield* Effect.flip(tools.execute("edit", {
        path,
        edits: [{ oldText: "second\n", newText: "second\r\n" }]
      }))
      expect(unchanged.message).toContain("no changes to apply")
      expect((yield* Effect.flip(tools.execute("edit", { path }))).message).toContain("Invalid input")
      expect(yield* fs.readFileString(path)).toBe(original)
      expect(yield* fs.readDirectory(cwd)).toEqual(["text"])
    })).pipe(Effect.provide(layer))
  ))
