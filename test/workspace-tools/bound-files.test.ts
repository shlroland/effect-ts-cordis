import { ContextMessages, contextMessagesPlugin, type PermissionTarget, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { App, Plugin } from "@etsc/core"
import {
  type Command,
  Environment,
  EnvironmentError,
  externalEnvironmentPlugin,
  type Files,
  providerPlugin
} from "@etsc/environment"
import { localProvider } from "@etsc/environment/local"
import {
  searchToolsPlugin,
  shellToolsPlugin,
  Skills,
  skillsPlugin,
  Workspace,
  workspaceInstructionsPlugin,
  workspacePlugin,
  workspaceToolsPlugin
} from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Path, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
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
  let disconnected = false
  const unavailable = new EnvironmentError({ reason: "Unavailable", message: "Target disconnected" })
  const files: Files = {
    stat: (p) => local.files.stat(physical(p)),
    open: (p) => local.files.open(physical(p)),
    openNoFollow: (p) => disconnected ? Effect.fail(unavailable) : local.files.openNoFollow!(physical(p)),
    readDirectoryEntries: (p) => local.files.readDirectoryEntries!(physical(p)),
    workspace: {
      lstat: (p) => access.lstat(physical(p)),
      realPath: (p) => disconnected ? Effect.fail(unavailable) : access.realPath(physical(p)).pipe(Effect.map(logical)),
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
    files,
    path,
    disconnect: () => {
      disconnected = true
    },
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

test("missing Environment keeps bound tools unavailable even with a valid host cwd", () =>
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
[[plugins]]
id = "search"
name = "@etsc/workspace-tools/search"
config = { environment = "bound", cwd = ${JSON.stringify(profileDir)} }
[[plugins]]
id = "shell"
name = "@etsc/workspace-tools/shell"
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

test("bound processes share approval identity, preserve argv and hide host logs", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { cwd, files, path } = yield* fixture
      const requests: Array<Command> = []
      let closed = 0
      let hostCalls = 0
      const host = ChildProcessSpawner.make(() => {
        hostCalls++
        return Effect.die("Unexpected host process")
      })
      const graph = externalEnvironmentPlugin("local").pipe(Plugin.provide(providerPlugin({
        acquire: () =>
          Effect.succeed({
            files,
            path,
            spawner: {
              modes: ["merged", "split"],
              spawn: Effect.fnUntraced(function*(request: Command) {
                requests.push(request)
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    closed++
                  })
                )
                const output = request.output === "merged"
                  ? { mode: "merged" as const, all: Stream.make(new TextEncoder().encode("prefix-tail")) }
                  : { mode: "split" as const, stdout: Stream.empty, stderr: Stream.empty }
                return { output, exitCode: Effect.succeed(request.output === "merged" ? 7 : 1), cancel: Effect.void }
              })
            }
          })
      })))
      const app = yield* App.launch(
        Plugin.mergeAll(
          graph,
          toolsPlugin(),
          workspacePlugin({ cwd, environment: "bound" }),
          shellToolsPlugin({ shellPath: "/target/sh", maxOutputBytes: 4 }),
          searchToolsPlugin({ cwd, environment: "bound", rgPath: "/target/rg" })
        )
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, host))
      const tools = yield* app.registry.get(Tools)
      const { bindingId } = yield* app.registry.get(Environment)
      const seen: Array<PermissionTarget> = []
      yield* tools.registerPolicy({
        visible: () => true,
        authorize: ({ targets }) =>
          Effect.sync(() => {
            seen.push(...targets)
          })
      })
      const command = "echo 'a b'"
      expect(yield* tools.execute("shell", { command })).toEqual({
        status: "exited",
        exitCode: 7,
        output: "tail",
        truncated: true
      })
      expect(closed).toBe(1)
      expect(yield* tools.execute("search", { pattern: "-a b", path: "file", literal: true })).toEqual({
        matches: [],
        truncated: false
      })
      expect(requests).toEqual([
        { command: "/target/sh", args: ["-c", command], cwd, output: "merged" },
        {
          command: "/target/rg",
          args: ["--no-config", "--json", "--hidden", "--fixed-strings", "--glob=!**/.git/**", "--", "-a b", "./file"],
          cwd,
          output: "split"
        }
      ])
      expect(seen).toEqual([{ action: "shell", resource: command, cwd, bindingId }, {
        action: "search",
        resource: cwd + "/file",
        bindingId
      }])
      expect(closed).toBe(2)
      expect(hostCalls).toBe(0)
    })).pipe(Effect.provide(layer))
  ))

test("bound instructions and skills read the target namespace during discovery, refresh and invocation", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, host, target, cwd, graph, disconnect } = yield* fixture
      const skillDir = ".agents/skills/review"
      const skillHeader = (description: string) => `---\nname: review\ndescription: ${description}\n---\n`
      for (const [root, label] of [[host, "Host"], [target, "Target"]] as const) {
        yield* fs.writeFileString(join(root, "AGENTS.md"), `${label} root instructions`)
        yield* fs.makeDirectory(join(root, "app", "nested"))
        yield* fs.writeFileString(join(root, "app", "nested", "AGENTS.md"), `${label} nested instructions`)
        yield* fs.writeFileString(join(root, "app", "nested", "file.txt"), label)
        yield* fs.makeDirectory(join(root, ".claude/rules"), { recursive: true })
        yield* fs.writeFileString(join(root, ".claude/rules/base.md"), `${label} rule`)
        yield* fs.makeDirectory(join(root, skillDir), { recursive: true })
        yield* fs.writeFileString(join(root, skillDir, "SKILL.md"), skillHeader(`${label} description`) + label)
        yield* fs.writeFileString(join(root, skillDir, `${label}.md`), `${label} resource`)
      }
      yield* fs.makeDirectory(join(target, "extra-skills", "extra"), { recursive: true })
      yield* fs.writeFileString(
        join(target, "extra-skills", "extra", "SKILL.md"),
        "---\nname: extra\ndescription: Configured target skill\n---\nExtra"
      )

      const app = yield* App.launch(Plugin.mergeAll(
        graph,
        contextMessagesPlugin(),
        toolsPlugin(),
        workspacePlugin({ cwd, environment: "bound" }),
        workspaceToolsPlugin(),
        workspaceInstructionsPlugin(),
        skillsPlugin({ directories: [join(host, "extra-skills")] })
      ))
      const tools = yield* app.registry.get(Tools)
      const contexts = yield* app.registry.get(ContextMessages)
      const { catalog } = yield* app.registry.get(Skills)
      const { bindingId } = yield* app.registry.get(Environment)
      expect(catalog.map(({ name, description }) => [name, description])).toEqual([
        ["extra", "Configured target skill"],
        ["review", "Target description"]
      ])
      const input = { sessionId: "bound" }
      const baseline = yield* contexts.prepare({ ...input, history: [] })
      expect(baseline.map(({ source }) => source)).toEqual(["workspace-instructions", "skill-catalog"])
      const instructions = baseline[0]!.text
      expect(instructions).toContain("Target root instructions")
      expect(instructions).toContain("Target rule")
      expect(instructions.indexOf("Target root instructions")).toBeLessThan(instructions.indexOf("Target rule"))
      expect(instructions).not.toContain("Host")
      expect(instructions).not.toContain("nested")

      const history = [
        ...baseline,
        {
          kind: "tool-result",
          name: "read",
          result: { kind: "success", value: { path: join(cwd, "nested/file.txt") } }
        }
      ] as const
      const refreshed = yield* contexts.prepare({ ...input, history })
      expect(refreshed).toMatchObject([{
        source: "workspace-instructions",
        text: expect.stringContaining("Target nested instructions")
      }])

      yield* fs.writeFileString(join(target, skillDir, "SKILL.md"), skillHeader("Target description") + "Fresh body")
      const seen: Array<PermissionTarget> = []
      yield* tools.registerPolicy({
        visible: () => true,
        authorize: ({ targets }) =>
          Effect.sync(() => {
            seen.push(...targets)
          })
      })
      const baseDir = join(host, skillDir)
      expect(yield* tools.execute("skill", { name: "review" })).toMatchObject({
        path: join(baseDir, "SKILL.md"),
        baseDir,
        content: "Fresh body",
        files: ["Target.md"]
      })
      expect(yield* contexts.prepare({ ...input, history: [...history, ...refreshed], inputs: ["/skill:review"] }))
        .toMatchObject([{ source: "skills", text: expect.stringContaining("Fresh body") }])
      expect(seen).toEqual(Array.from({ length: 2 }, () => ({ action: "skill", resource: "review", bindingId })))
      expect(yield* tools.execute("read", { path: join(baseDir, "Target.md") })).toMatchObject({
        content: "Target resource"
      })

      disconnect()
      expect((yield* Effect.flip(tools.execute("skill", { name: "review" }))).message).toContain("Target disconnected")
      expect((yield* Effect.flip(contexts.prepare({ ...input, history }))).message).toContain("Target disconnected")
    })).pipe(Effect.provide(layer))
  ))

test("implicit readers require their target file capabilities at registration", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { cwd, files, path } = yield* fixture
      const launch = (
        configuredFiles: Files,
        plugin: ReturnType<typeof workspaceInstructionsPlugin | typeof skillsPlugin>
      ) =>
        App.launch(Plugin.mergeAll(
          externalEnvironmentPlugin("limited").pipe(
            Plugin.provide(providerPlugin({ acquire: () => Effect.succeed({ path, files: configuredFiles }) }))
          ),
          contextMessagesPlugin(),
          toolsPlugin(),
          workspacePlugin({ cwd, environment: "bound" }),
          plugin
        ))
      const basic: Files = { stat: files.stat, open: files.open, workspace: files.workspace! }
      expect(yield* Effect.flip(launch(basic, workspaceInstructionsPlugin()))).toMatchObject({ _tag: "ChildFailed" })
      const lists: Files = { ...basic, readDirectoryEntries: files.readDirectoryEntries! }
      expect(yield* Effect.flip(launch(lists, skillsPlugin()))).toMatchObject({ _tag: "ChildFailed" })
    })).pipe(Effect.provide(layer))
  ))
