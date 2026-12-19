import { Approval, type ApprovalRequest, type PermissionEvents, permissionsPlugin } from "@etsc/agent-permissions"
import { ContextMessages, contextMessagesPlugin, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { App, Events, Plugin } from "@etsc/core"
import { shellToolsPlugin, skillsPlugin, workspacePlugin, workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, Fiber, FileSystem, Queue } from "effect"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"
import { awaitProfile } from "./profile.ts"

const fixture = Effect.fnUntraced(function*() {
  const fs = yield* FileSystem.FileSystem
  const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const root = join(parent, "project")
  const cwd = join(root, "app")
  yield* fs.makeDirectory(cwd, { recursive: true })
  return { fs, root, parent, cwd }
})

test("a TOML policy hides forbidden capabilities and enforces file, search and external targets", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, root, parent, cwd } = yield* fixture()
      yield* fs.writeFileString(join(parent, "package.json"), "{}")
      yield* fs.writeFileString(
        join(parent, "profile.toml"),
        `
[[plugins]]
id = "tools"
name = "@etsc/agent-runtime/tools"
[[plugins]]
id = "policy"
name = "@etsc/agent-permissions"
[plugins.config]
rules = [
  { action = "read", resource = "*", effect = "allow" },
  { action = "read", resource = "*/private", effect = "deny" },
  { action = "edit", resource = "*", effect = "allow" },
  { action = "edit", resource = "*/protected", effect = "deny" },
  { action = "shell", resource = "*", effect = "deny" },
  { action = "search", resource = "*/app", effect = "deny" },
  { action = "external_directory", resource = "*", effect = "deny" }
]
[[plugins]]
id = "workspace"
name = "@etsc/workspace-tools/workspace"
config = { cwd = ${JSON.stringify(cwd)}, root = ${JSON.stringify(root)} }
[[plugins]]
id = "files"
name = "@etsc/workspace-tools"
[[plugins]]
id = "search"
name = "@etsc/workspace-tools/search"
[[plugins]]
id = "shell"
name = "@etsc/workspace-tools/shell"
`
      )
      const { launched } = yield* boot({
        profileDir: parent,
        installAnchor: join(import.meta.dir, "profile/package.json")
      })
      yield* awaitProfile(launched.root)
      const tools = yield* launched.registry.get(Tools)
      const snapshot = yield* tools.snapshot
      expect(snapshot.definitions.map(({ name }) => name).sort()).toEqual(["edit", "read", "search", "write"])
      expect((yield* Effect.flip(snapshot.execute("shell", { command: "pwd" }))).message).toContain("not offered")
      yield* fs.writeFileString(join(root, "private"), "private")
      yield* fs.writeFileString(join(parent, "outside"), "outside")
      yield* fs.symlink("../private", join(cwd, "alias"))
      yield* fs.symlink(parent, join(cwd, "link"))
      yield* fs.writeFileString(join(cwd, "protected"), "same")
      const deny = Effect.fnUntraced(function*(name: string, input: Record<string, string>) {
        expect((yield* Effect.flip(tools.execute(name, input))).message).toContain("denied")
      })
      yield* deny("shell", { command: "pwd" })
      yield* deny("read", { path: "alias" })
      yield* deny("read", { path: "link/outside" })
      yield* deny("read", { path: "../../outside" })
      yield* deny("search", { pattern: "foo" })
      yield* deny("search", { pattern: "foo", path: "link" })
      yield* deny("write", { path: "link/new/item", content: "no" })
      expect(yield* fs.exists(join(parent, "new"))).toBe(false)
      yield* deny("write", { path: "./protected", content: "new" })
      yield* deny("edit", { path: "protected", oldText: "same", newText: "new" })
      expect(yield* fs.readFileString(join(cwd, "protected"))).toBe("same")
      yield* tools.execute("write", { path: "../new/item", content: "ok" })
      expect(yield* tools.execute("read", { path: "../new/item" })).toMatchObject({ content: "ok" })
    })).pipe(Effect.provide(layer))
  ))

test("approval rechecks symlinks, omits file bodies, and reports shell cwd and command exactly", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, root, cwd } = yield* fixture()
      const app = yield* App.launch(Plugin.mergeAll(
        toolsPlugin(),
        workspaceToolsPlugin({ cwd }),
        shellToolsPlugin({ cwd }),
        permissionsPlugin({ interactive: true })
      ))
      const tools = yield* app.registry.get(Tools)
      const approval = yield* app.registry.get(Approval)
      const requests = yield* Queue.unbounded<ApprovalRequest>()
      const events = Events.typed<PermissionEvents>(app.events)
      yield* events.on("etsc/approval/requested", (request) => Queue.offer(requests, request))
      yield* fs.makeDirectory(join(cwd, "real"))
      yield* fs.symlink("real", join(cwd, "link"))
      const write = yield* Effect.forkChild(
        Effect.flip(tools.execute("write", { path: "link/file", content: "secret" }))
      )
      const request = yield* Queue.take(requests)
      expect(request.targets).toEqual([{
        action: "edit",
        resource: join(cwd, "real/file"),
        bindingId: expect.any(String)
      }])
      expect(JSON.stringify(request)).not.toContain("secret")
      yield* fs.remove(join(cwd, "link"))
      yield* fs.symlink(root, join(cwd, "link"))
      expect(yield* approval.respond({ ...request, decision: "allow-once" })).toBe(true)
      expect((yield* Fiber.join(write)).message).toContain("target changed")
      expect(yield* fs.exists(join(root, "file"))).toBe(false)
      const command = "printf 'hello world'"
      const shell = yield* Effect.forkChild(tools.execute("shell", { command }))
      const call = yield* Queue.take(requests)
      expect(call.targets).toEqual([{ action: "shell", resource: command, cwd, bindingId: expect.any(String) }])
      expect(yield* approval.respond({ ...call, decision: "allow-once" })).toBe(true)
      expect(yield* Fiber.join(shell)).toMatchObject({ exitCode: 0 })
    })).pipe(Effect.provide(layer))
  ))

test("skill policy filters the catalog before budgeting and applies to both explicit and model invocation", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, root, cwd } = yield* fixture()
      for (const name of ["denied", "listed"]) {
        const dir = join(root, ".agents/skills", name)
        yield* fs.makeDirectory(dir, { recursive: true })
        yield* fs.writeFileString(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Demo\n---\nBody`)
      }
      const app = yield* App.launch(Plugin.mergeAll(
        toolsPlugin(),
        contextMessagesPlugin(),
        workspacePlugin({ root, cwd }),
        skillsPlugin({ maxCatalogBytes: 70 }),
        permissionsPlugin({
          rules: [
            { action: "skill", resource: "*", effect: "deny" },
            { action: "skill", resource: "listed", effect: "allow" }
          ]
        })
      ))
      const contexts = yield* app.registry.get(ContextMessages)
      const tools = yield* app.registry.get(Tools)
      const prepare = (inputs: Array<string>) => contexts.prepare({ sessionId: "one", history: [], inputs })
      const entries = yield* prepare(["/skill:listed"])
      expect(entries[0]?.text).toContain("listed")
      expect(entries[0]?.text).not.toContain("denied")
      expect(entries[1]?.text).toContain("Body")
      expect((yield* Effect.flip(prepare(["/skill denied"]))).message).toContain("Permission denied")
      expect((yield* Effect.flip(tools.execute("skill", { name: "denied" }))).message).toContain("Permission denied")
      expect(yield* tools.execute("skill", { name: "listed" })).toMatchObject({ content: "Body" })
    })).pipe(Effect.provide(layer))
  ))
