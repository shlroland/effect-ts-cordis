import { type PermissionTarget, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { App, Plugin } from "@etsc/core"
import { Environment, externalEnvironmentPlugin, type Files, providerPlugin } from "@etsc/environment"
import { localProvider } from "@etsc/environment/local"
import { Workspace, workspacePlugin, workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"

const fixture = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const target = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  for (const dir of [host, target]) {
    yield* fs.makeDirectory(path.join(dir, "app"))
    yield* fs.writeFileString(path.join(dir, "app", "file"), dir === host ? "host" : "target")
  }
  yield* fs.makeDirectory(path.join(target, ".git"))
  const cwd = path.join(host, "app")
  const physical = (p: string) => path.resolve(target, path.relative(host, p))
  const logical = (p: string) => path.resolve(host, path.relative(target, p))
  const local = yield* (yield* localProvider).acquire()
  const access = local.files.workspace!
  let conflict = false
  const files: Files = {
    stat: (p) => local.files.stat(physical(p)),
    open: (p) => local.files.open(physical(p)),
    workspace: {
      lstat: (p) => access.lstat(physical(p)),
      realPath: (p) => access.realPath(physical(p)).pipe(Effect.map(logical)),
      snapshot: (p) => access.snapshot(physical(p)),
      commit: (change) =>
        Effect.gen(function*() {
          const destination = physical(change.path)
          if (conflict) yield* fs.writeFileString(destination, "changed elsewhere")
          yield* access.commit({ ...change, path: destination })
        })
    }
  }
  const graph = externalEnvironmentPlugin("project").pipe(
    Plugin.provide(providerPlugin({ acquire: () => Effect.succeed({ path, files }) }))
  )
  return {
    fs,
    host,
    target,
    cwd,
    graph,
    changeBeforeCommit: () => {
      conflict = true
    }
  }
})

test("Workspace discovery, approvals, read, edit and write share the selected filesystem", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, host, target, cwd, graph, changeBeforeCommit } = yield* fixture
      const app = yield* App.launch(
        Plugin.mergeAll(graph, toolsPlugin(), workspacePlugin({ cwd, environment: "bound" }), workspaceToolsPlugin())
      )
      const tools = yield* app.registry.get(Tools)
      const binding = yield* app.registry.get(Environment)
      expect((yield* app.registry.get(Workspace)).root).toBe(host)
      const seen: Array<PermissionTarget> = []
      yield* tools.registerPolicy({
        visible: () => true,
        authorize: ({ targets }) =>
          Effect.sync(() => {
            seen.push(...targets)
          })
      })
      expect(yield* tools.execute("read", { path: "file" })).toMatchObject({ content: "target" })
      yield* tools.execute("edit", { path: "file", oldText: "target", newText: "edited" })
      yield* tools.execute("write", { path: "../new/child", content: "new" })
      expect(yield* fs.readFileString(target + "/new/child")).toBe("new")
      expect(yield* fs.exists(host + "/new")).toBe(false)
      expect(yield* fs.readFileString(target + "/app/file")).toBe("edited")
      expect(seen).toEqual([
        { action: "read", resource: cwd + "/file", bindingId: binding.bindingId },
        { action: "edit", resource: cwd + "/file", bindingId: binding.bindingId },
        { action: "edit", resource: host + "/new/child", bindingId: binding.bindingId }
      ])
      changeBeforeCommit()
      const fail = yield* Effect.flip(tools.execute("edit", { path: "file", oldText: "edited", newText: "lost" }))
      expect(fail.message).toContain("changed during edit")
      expect(yield* fs.readFileString(target + "/app/file")).toBe("changed elsewhere")
      expect(yield* fs.readDirectory(target + "/app")).toEqual(["file"])
      expect(yield* fs.readFileString(cwd + "/file")).toBe("host")
    })).pipe(Effect.provide(layer))
  ))

test("an explicit cwd on bound file tools stays in the selected environment", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, cwd, graph, target } = yield* fixture
      const app = yield* App.launch(
        Plugin.mergeAll(graph, toolsPlugin(), workspaceToolsPlugin({ cwd, environment: "bound" }))
      )
      const tools = yield* app.registry.get(Tools)
      yield* tools.execute("write", { path: "file", content: "after" })
      expect(yield* fs.readFileString(target + "/app/file")).toBe("after")
      expect(yield* fs.readFileString(cwd + "/file")).toBe("host")
    })).pipe(Effect.provide(layer))
  ))

test("missing Environment keeps bound files unavailable even with a valid host cwd", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const profileDir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(join(profileDir, "package.json"), "{}")
      yield* fs.writeFileString(
        join(profileDir, "profile.toml"),
        `
[[plugins]]
id = "tools"
name = "@etsc/agent-runtime/tools"
[[plugins]]
id = "files"
name = "@etsc/workspace-tools"
config = { environment = "bound", cwd = ${JSON.stringify(profileDir)} }
`
      )
      const { launched } = yield* boot({
        profileDir,
        installAnchor: join(import.meta.dir, "../../packages/workspace-tools/package.json")
      })
      const tools = yield* launched.registry.get(Tools)
      expect(yield* tools.list).toEqual([])
      expect(yield* Effect.isFailure(tools.execute("write", { path: "unexpected", content: "x" }))).toBe(true)
      expect(yield* fs.exists(join(profileDir, "unexpected"))).toBe(false)
    })).pipe(Effect.provide(layer))
  ))
