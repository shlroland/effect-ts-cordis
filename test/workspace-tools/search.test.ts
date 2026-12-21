import { ToolError, type ToolEvents, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { App, Events, Instance, Plugin } from "@etsc/core"
import { searchToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"

test.skipIf(Bun.which("rg") === null)(
  "a profile uses ripgrep to search and returns locations usable by read",
  () =>
    Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const cwd = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(join(cwd, ".git"))
        yield* fs.writeFileString(join(cwd, ".git", "text.ts"), "function Needle() {}\n")
        yield* fs.writeFileString(join(cwd, ".gitignore"), "ignored.ts\n")
        yield* fs.writeFileString(join(cwd, "ignored.ts"), "function Needle() {}\n")
        yield* fs.writeFileString(join(cwd, "note.txt"), "function Needle() {}\n")
        yield* fs.writeFileString(
          join(cwd, "main.ts"),
          "// line one\nfunction Needle() {}\nneedle.some\nneedleXsome\nneedle.some\nneedle.some\n"
        )
        yield* fs.writeFileString(join(cwd, "long.ts"), "😀".repeat(1400) + "find-me" + "😀".repeat(1400) + "\n")
        yield* fs.writeFileString(join(cwd, "-"), "-switch\n")
        yield* fs.writeFileString(join(cwd, "package.json"), "{}")
        yield* fs.writeFileString(
          join(cwd, "profile.toml"),
          `
[[plugins]]
id = "tools"
name = "@etsc/agent-runtime/tools"

[[plugins]]
id = "files"
name = "@etsc/workspace-tools"
config = { cwd = ${JSON.stringify(cwd)} }

[[plugins]]
id = "search"
name = "@etsc/workspace-tools/search"
config = { cwd = ${JSON.stringify(cwd)}, maxMatches = 2 }
`
        )
        const { launched } = yield* boot({
          profileDir: cwd,
          installAnchor: join(import.meta.dir, "../../packages/workspace-tools/package.json")
        })
        const tools = yield* launched.registry.get(Tools)
        const path = join(cwd, "main.ts")
        expect(
          yield* tools.execute("search", { pattern: "^function needle\\(", glob: "main*.ts", caseSensitive: false })
        )
          .toEqual({
            matches: [{ path, line: 2, text: "function Needle() {}" }],
            truncated: false
          })
        expect(yield* tools.execute("search", { pattern: "^function Needle\\(" })).toEqual({
          matches: expect.arrayContaining([
            { path, line: 2, text: "function Needle() {}" },
            { path: join(cwd, "note.txt"), line: 1, text: "function Needle() {}" }
          ]),
          truncated: false
        })
        expect(yield* tools.execute("read", { path, offset: 2, limit: 1 })).toMatchObject({
          content: "function Needle() {}\n"
        })
        expect(yield* tools.execute("search", { pattern: "needle.some", path: "main.ts", literal: true, limit: 50 }))
          .toEqual({
            matches: [
              { path, line: 3, text: "needle.some" },
              { path, line: 5, text: "needle.some" }
            ],
            truncated: true
          })
        expect(yield* tools.execute("search", { pattern: "-switch", path: "-" })).toEqual({
          matches: [{ path: join(cwd, "-"), line: 1, text: "-switch" }],
          truncated: false
        })
        expect(yield* tools.execute("search", { pattern: "find-me", path: "long.ts" })).toMatchObject({
          matches: [{
            path: join(cwd, "long.ts"),
            line: 1,
            text: expect.stringMatching(/^…😀+find-me😀+…$/u),
            textTruncated: true
          }],
          truncated: false
        })
        expect(yield* tools.execute("search", { pattern: "absent", path: "main.ts" })).toEqual({
          matches: [],
          truncated: false
        })
        expect((yield* Effect.flip(tools.execute("search", { pattern: "[", path: "main.ts" }))).message).toContain(
          "regex"
        )
      })).pipe(Effect.provide(layer))
    )
)

test("search reports a missing configured ripgrep and uses the Tools approval hook", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const rgPath = join(cwd, "missing-rg")
      const graph = searchToolsPlugin({ cwd, rgPath }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      const input = { pattern: "a" }
      expect((yield* Effect.flip(tools.execute("search", input))).message).toContain(`Cannot find ripgrep (${rgPath})`)
      yield* Events.typed<ToolEvents>(launched.events).on(
        "etsc/tools/pre-execute",
        () => Effect.fail(new ToolError({ message: "Denied" }))
      )
      expect((yield* Effect.flip(tools.execute("search", input))).message).toBe("Denied")
      yield* Instance.dispose(launched.root)
      expect(yield* tools.list).toEqual([])
    })).pipe(Effect.provide(layer))
  ))

test("search stops ripgrep on result limits and timeout", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const rgPath = join(cwd, "test-rg")
      const event = (line: number, text: string) =>
        JSON.stringify({
          type: "match",
          data: { path: { text: "main.ts" }, lines: { text }, line_number: line, submatches: [{ start: 0 }] }
        })
      yield* fs.writeFileString(
        rgPath,
        `#!/bin/sh
printf '%s' "$$" > started
for argument do
  if [ "$argument" = 'wait' ]; then exec sleep 20; fi
done
printf '%s\n' '${event(1, "first\n")}' '${event(2, "b".repeat(512) + "\n")}'
exec sleep 20
`
      )
      yield* fs.chmod(rgPath, 0o755)
      const graph = searchToolsPlugin({ cwd, rgPath, maxOutputBytes: 300, timeoutMs: 1000 }).pipe(
        Plugin.provide(toolsPlugin())
      )
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      const expected = { matches: [{ path: join(cwd, "main.ts"), line: 1, text: "first" }], truncated: true }
      const pid = fs.readFileString(join(cwd, "started")).pipe(Effect.map(Number))
      expect(yield* tools.execute("search", { pattern: "emit", limit: 1 })).toEqual(expected)
      const limitedPid = yield* pid
      expect(() => process.kill(limitedPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
      expect(yield* tools.execute("search", { pattern: "emit" })).toEqual(expected)
      const byteLimitedPid = yield* pid
      expect(() => process.kill(byteLimitedPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
      expect((yield* Effect.flip(tools.execute("search", { pattern: "wait" }))).message).toContain("Search timed out")
      const timedOutPid = yield* pid
      expect(() => process.kill(timedOutPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
    })).pipe(Effect.provide(layer))
  ))
