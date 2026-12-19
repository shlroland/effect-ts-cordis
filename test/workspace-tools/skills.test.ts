import {
  AgentLoop,
  type AgentLoopEvents,
  type ContextBudgets,
  type ContextMessage,
  ContextMessages,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin as agentRuntimePlugin,
  renderContextText,
  type SessionEvent,
  SessionManager,
  ToolError,
  type ToolEvents,
  Tools
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { App, Events, Instance, Plugin } from "@etsc/core"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { Skills, type SkillsOptions, skillsPlugin, workspacePlugin, workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { LanguageModel, type Prompt } from "effect/ai"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"
import { modelStream } from "../agent/model-stream.ts"
import { awaitProfile } from "./profile.ts"

const skill = (name: string, body: string, fields = "") =>
  `---\nname: ${name}\ndescription: Use ${name} for review.\n${fields}---\n${body}`

const fixture = Effect.fnUntraced(function*() {
  const fs = yield* FileSystem.FileSystem
  const parent = yield* fs.makeTempDirectoryScoped()
  const root = join(parent, "project")
  const cwd = join(root, "app")
  yield* fs.makeDirectory(cwd, { recursive: true })
  const write = Effect.fnUntraced(function*(directory: string, contents: string) {
    const baseDir = join(root, directory)
    yield* fs.makeDirectory(baseDir, { recursive: true })
    yield* fs.writeFileString(join(baseDir, "SKILL.md"), contents)
    return yield* fs.realPath(baseDir)
  })
  const launch = Effect.fnUntraced(function*(options: SkillsOptions = {}) {
    const app = yield* App.launch(Plugin.mergeAll(
      memorySessionPersistencePlugin(),
      agentRuntimePlugin(),
      workspacePlugin({ root, cwd }),
      workspaceToolsPlugin(),
      skillsPlugin(options)
    ))
    return {
      app,
      tools: yield* app.registry.get(Tools),
      skills: yield* app.registry.get(Skills),
      contexts: yield* app.registry.get(ContextMessages)
    }
  })
  return { fs, parent, root, cwd, write, launch }
})

test("profile exposes only metadata and loads fresh SKILL.md content with a usable resource directory", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, root, cwd, write } = yield* fixture()
      const header =
        "\uFEFF---\r\nname: review\r\ndescription: >-\r\n  Inspect\r\n  code.\r\nallowed-tools: shell\r\n---\r\n"
      const baseDir = yield* write(".agents/skills/team/review", header + "Old body")
      yield* fs.writeFileString(join(baseDir, "notes.md"), "Checklist")
      yield* write("app/.claude/skills/private", skill("private", "Secret", "disable-model-invocation: true\n"))
      yield* fs.writeFileString(join(root, "package.json"), "{}")
      yield* fs.writeFileString(
        join(root, "profile.toml"),
        `
[[plugins]]
id = "runtime"
name = "@etsc/agent-runtime"
[[plugins]]
id = "sessions"
name = "@etsc/session-persistence"
[[plugins]]
id = "workspace"
name = "@etsc/workspace-tools/workspace"
config = { cwd = ${JSON.stringify(cwd)}, root = ${JSON.stringify(root)} }
[[plugins]]
id = "skills"
name = "@etsc/workspace-tools/skills"
[[plugins]]
id = "files"
name = "@etsc/workspace-tools"
`
      )
      const { launched } = yield* boot({
        profileDir: root,
        installAnchor: join(import.meta.dir, "../../packages/workspace-tools/package.json")
      })
      yield* awaitProfile(launched.root)
      const tools = yield* launched.registry.get(Tools)
      const skills = yield* launched.registry.get(Skills)
      expect(skills.catalog.map((item) => item.name)).toEqual(["private", "review"])
      const offered = yield* tools.list
      expect(offered.map((item) => item.name).sort()).toEqual(["edit", "read", "skill", "write"])
      const description = offered.find((item) => item.name === "skill")!.description
      expect(description).not.toContain("Inspect code.")
      const contexts = yield* launched.registry.get(ContextMessages)
      const history = yield* contexts.prepare({ sessionId: "profile", history: [] })
      expect(history.map(({ source }) => source)).toEqual(["skill-catalog"])
      expect(history[0]?.text).toContain("Inspect code.")
      expect(history[0]?.text).not.toContain("Old body")
      expect(history[0]?.text).not.toContain("private")
      expect(yield* contexts.prepare({ sessionId: "profile", history })).toEqual([])
      yield* fs.writeFileString(join(baseDir, "SKILL.md"), header + "Read notes.md 你好")
      expect(yield* tools.execute("skill", { name: "review" })).toEqual({
        name: "review",
        baseDir,
        path: join(baseDir, "SKILL.md"),
        files: ["notes.md"],
        filesTruncated: false,
        content: "Read notes.md 你好"
      })
      expect(yield* tools.execute("read", { path: join(baseDir, "notes.md") })).toMatchObject({ content: "Checklist" })
      for (const name of ["private", "../review", "missing"]) {
        expect((yield* Effect.flip(tools.execute("skill", { name }))).message).toContain("unavailable")
      }
      yield* fs.writeFileString(
        join(baseDir, "SKILL.md"),
        skill("review", "Changed", "disable-model-invocation: true\n")
      )
      expect((yield* Effect.flip(tools.execute("skill", { name: "review" }))).message).toContain("metadata changed")
    })).pipe(Effect.provide(layer))
  ))

test("skill precedence is local first, then configured order, with silent conflicts by default", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch } = yield* fixture()
      yield* write(".agents/skills/review", skill("review", "root"))
      yield* write("app/.pi/skills/review", skill("review", "near"))
      yield* write("app/.claude/skills/review", skill("review", "closer priority"))
      yield* write("app/.agents/skills/manual", skill("manual", "explicit only", "disable-model-invocation: true\n"))
      yield* write(".agents/skills/manual", skill("manual", "fallback"))
      yield* write("extras/review", skill("review", "extra"))
      yield* write("extras/z/action", skill("action", "later path"))
      yield* write("extras/a/action", skill("action", "first path"))
      yield* write("other/action", skill("action", "second directory"))
      const { skills, tools, contexts } = yield* launch({ directories: ["extras", "other"] })
      expect(skills.diagnostics).toEqual([])
      expect(skills.catalog.map((item) => item.name)).toEqual(["action", "manual", "review"])
      expect(yield* tools.execute("skill", { name: "review" })).toMatchObject({ content: "closer priority" })
      expect(yield* tools.execute("skill", { name: "action" })).toMatchObject({ content: "first path" })
      expect((yield* Effect.flip(tools.execute("skill", { name: "manual" }))).message).toContain("unavailable")
      expect(yield* contexts.prepare({ sessionId: "test", history: [], inputs: ["/skill:manual"] }))
        .toMatchObject([{ source: "skill-catalog" }, { text: expect.stringContaining("explicit only") }])
    })).pipe(Effect.provide(layer))
  ))

test("optional conflict warnings identify the selected and ignored paths alongside other diagnostics", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, parent, root, write, launch } = yield* fixture()
      const a = yield* write(".agents/skills/dup", skill("dup", "A"))
      const b = yield* write(".opencode/skills/dup", skill("dup", "B"))
      yield* write(".pi/skills/invalid", "---\nname: invalid\n---\nNo description")
      yield* write(".agents/skills/broken", "---\nname: [invalid\n---\nBody")
      const valid = yield* write("custom/check", skill("check", "OK"))
      yield* write("custom/check/references/hidden", skill("hidden", "Example"))
      const outside = yield* write("../external/escape", skill("escape", "Ignore"))
      yield* fs.symlink(outside, join(root, ".agents/skills/escape"))
      yield* fs.symlink(join(root, "custom"), join(root, "custom/loop"))
      yield* write("../trusted/external", skill("external", "Trusted"))
      const { skills, tools } = yield* launch({
        directories: ["custom", valid, join(parent, "trusted")],
        warnOnConflict: true
      })
      expect(skills.catalog.map((item) => item.name)).toEqual(["check", "dup", "external"])
      const warnings = skills.diagnostics.join("\n")
      for (const fragment of [`using ${a}`, `ignoring ${b}`, "invalid", "broken", "escape"]) {
        expect(warnings).toContain(fragment)
      }
      expect(yield* tools.execute("skill", { name: "dup" })).toMatchObject({ content: "A" })
      expect(yield* tools.execute("skill", { name: "check" })).toMatchObject({ content: "OK" })
      yield* fs.remove(join(valid, "SKILL.md"))
      yield* fs.symlink(join(outside, "SKILL.md"), join(valid, "SKILL.md"))
      expect((yield* Effect.flip(tools.execute("skill", { name: "check" }))).message).toContain("discovered path")
    })).pipe(Effect.provide(layer))
  ))

test("body validation is lazy and bounded, and model calls obey tool approval and plugin lifetime", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, write, launch } = yield* fixture()
      const file = skill("check", "中文")
      const dir = yield* write(".agents/skills/check", file)
      const invalid = yield* write(".agents/skills/bad", skill("bad", ""))
      yield* fs.writeFile(join(invalid, "SKILL.md"), Buffer.concat([Buffer.from(skill("bad", "")), Buffer.of(255)]))
      const { app, tools, skills, contexts } = yield* launch({ maxFileBytes: Buffer.byteLength(file) })
      expect(skills.catalog).toHaveLength(2)
      expect(yield* tools.execute("skill", { name: "check" })).toMatchObject({ content: "中文" })
      const load = (name: string) => Effect.flip(tools.execute("skill", { name }))
      expect((yield* load("bad")).message).toMatch(/UTF-?8/i)
      yield* fs.writeFileString(join(dir, "SKILL.md"), file + "!")
      expect((yield* load("check")).message).toContain("exceeds")
      yield* Events.typed<ToolEvents>(app.events).on(
        "etsc/tools/pre-execute",
        () => Effect.fail(new ToolError({ message: "Denied" }))
      )
      expect((yield* load("check")).message).toBe("Denied")
      yield* Instance.dispose(app.root)
      expect(yield* tools.list).toEqual([])
      expect(yield* contexts.prepare({ sessionId: "x", history: [], inputs: ["/skill:check"] })).toEqual([])
    })).pipe(Effect.provide(layer))
  ))

test("a user-only skill is committed once per explicit input, including steering, refresh and JSONL replay", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, parent, root, cwd, write } = yield* fixture()
      const dir = yield* write(
        ".agents/skills/manual",
        skill("manual", "Manual instructions", "disable-model-invocation: true\n")
      )
      const prompts: Array<Prompt.Prompt["content"]> = []
      const open = Effect.fnUntraced(function*(id?: string) {
        const { registry, events } = yield* App.launch(Plugin.mergeAll(
          jsonlSessionPersistencePlugin({ root: join(parent, "logs") }),
          agentRuntimePlugin({ config: { systemPrompt: "Stable" } }),
          workspacePlugin({ cwd, root }),
          skillsPlugin()
        ))
        const manager = yield* registry.get(SessionManager)
        const session = yield* (id ? manager.resume(id) : manager.create)
        const llm = yield* registry.get(Llm)
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Expected streaming"),
          streamText: ({ prompt }) =>
            modelStream(Effect.sync(() => {
              prompts.push(prompt.content)
              return [{ type: "text-delta", id: "answer", delta: "Done" }]
            }))
        })
        const ref = Model.make({ providerId: "test", id: "test" })
        yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
        const loop = yield* registry.get(AgentLoop)
        const run = (text: string, inputs: ReadonlyArray<string> = []) =>
          loop.runTurn({
            model: ref,
            session,
            text,
            takeSteering: () =>
              Effect.sync(() => {
                const next = inputs
                inputs = []
                return next
              })
          })
        return { session, run, events: Events.typed<AgentLoopEvents>(events) }
      })
      const id = yield* Effect.scoped(Effect.gen(function*() {
        const { session, run, events } = yield* open()
        yield* events.on(
          "etsc/agent/pre-step",
          Effect.fnUntraced(function*(step) {
            yield* fs.writeFileString(
              join(dir, "SKILL.md"),
              skill("manual", "Updated instructions", "disable-model-invocation: true\n")
            ).pipe(Effect.orDie)
            yield* step.refreshRequest
          }),
          { once: true }
        )
        yield* run("/skill:manual check src", ["Also check tests", "/skill manual again"])
        expect(prompts[0]?.map(({ role }) => role)).toEqual(["system", "user"])
        expect(prompts[0]?.[1]).toMatchObject({
          content: [
            { text: "/skill:manual check src" },
            { text: expect.stringContaining("Manual instructions") }
          ]
        })
        expect(prompts[0]).toEqual(prompts[1]?.slice(0, 2))
        expect(prompts[1]?.at(-1)).toMatchObject({
          content: [
            { text: "Also check tests" },
            { text: "/skill manual again" },
            { text: expect.stringContaining("Updated instructions") }
          ]
        })
        const contexts = (yield* session.history).filter((event) => event.kind === "context")
        expect(contexts.map((event) => event.delivery)).toEqual(["once", "once"])
        expect(contexts[0]?.text).toContain(dir)
        return session.id
      }))
      yield* fs.remove(dir, { recursive: true })
      const { session, run } = yield* open(id)
      yield* run("Explain /skill:manual")
      expect((yield* session.history).filter((event) => event.kind === "context")).toHaveLength(2)
      expect(JSON.stringify(prompts[2])).toContain("Manual instructions")
      expect((yield* Effect.flip(run("/skill:manual again"))).message).toContain("unavailable")
      expect(prompts).toHaveLength(3)
    })).pipe(Effect.provide(layer))
  ))

test("model invocation returns a paired tool result without injecting another copy as context", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch } = yield* fixture()
      const baseDir = yield* write(".agents/skills/review", skill("review", "Run checklist", "user-invocable: false\n"))
      const { app } = yield* launch()
      const llm = yield* app.registry.get(Llm)
      const loop = yield* app.registry.get(AgentLoop)
      const session = yield* (yield* app.registry.get(SessionManager)).create
      let requests = 0
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected streaming"),
        streamText: ({ prompt }) =>
          modelStream(Effect.sync(() => {
            if (++requests === 1) {
              expect(JSON.stringify(prompt)).not.toContain("Run checklist")
              return [{ type: "tool-call", id: "s1", name: "skill", params: { name: "review" } }]
            }
            expect(prompt.content.at(-1)).toMatchObject({
              role: "tool",
              content: [{ id: "s1", name: "skill", result: { baseDir, content: "Run checklist" } }]
            })
            return [{ type: "text-delta", id: "reply", delta: "Done" }]
          }))
      })
      const ref = Model.make({ providerId: "test", id: "test" })
      yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
      const run = (text: string) => loop.runTurn({ model: ref, session, text })
      expect(yield* run("Review this")).toBe("Done")
      const contexts = (yield* session.history).filter((event) => event.kind === "context")
      expect(contexts.map(({ source }) => source)).toEqual(["skill-catalog"])
      expect(contexts[0]?.text).toContain("Use review for review.")
      expect(contexts[0]?.text).not.toContain("Run checklist")
      expect((yield* Effect.flip(run("/skill:review"))).message).toContain("unavailable")
      expect(requests).toBe(2)
    })).pipe(Effect.provide(layer))
  ))

test("optional summary budget never grants or revokes invocation rights", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch } = yield* fixture()
      yield* write(".agents/skills/b", skill("b", "Instructions B"))
      yield* write(".agents/skills/a", skill("a", "Instructions A"))
      yield* write(".agents/skills/restricted", skill("restricted", "Secret", "disable-model-invocation: true\n"))
      const first = "Available skill: {\"name\":\"a\",\"description\":\"Use a for review.\"}"
      for (const maxCatalogBytes of [Buffer.byteLength(first), 1]) {
        const { skills, tools, contexts } = yield* launch({ maxCatalogBytes })
        expect(skills.diagnostics).toEqual([expect.stringContaining("maxCatalogBytes")])
        const history = yield* contexts.prepare({ sessionId: "test", history: [] })
        expect(history.map((m) => m.text)).toEqual(maxCatalogBytes === 1 ? [] : [first])
        expect(yield* tools.execute("skill", { name: "b" })).toMatchObject({ content: "Instructions B" })
        expect((yield* Effect.flip(tools.execute("skill", { name: "restricted" }))).message).toContain("unavailable")
        const input = { sessionId: "test", history, inputs: ["/skill:b inspect"] }
        expect(yield* contexts.prepare(input)).toMatchObject([{
          source: "skills",
          delivery: "once",
          text: expect.stringContaining("Instructions B")
        }])
      }
    })).pipe(Effect.provide(layer))
  ))

test("catalog updates only changed summaries and rebuilds when the baseline leaves visible history", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch, fs } = yield* fixture()
      const dir = yield* write(".agents/skills/a", skill("a", "A"))
      yield* write(".agents/skills/b", skill("b", "B"))
      yield* write(".agents/skills/c", skill("c", "C"))
      const initial = yield* launch()
      const sessionId = "one"
      const history = yield* initial.contexts.prepare({ sessionId, history: [] })
      yield* fs.remove(dir, { recursive: true })
      yield* write(".agents/skills/b", skill("b", "B").replace("Use b for review.", "New description"))
      yield* write(".agents/skills/d", skill("d", "D"))
      const next = yield* launch()
      expect(yield* next.tools.list).toEqual(yield* initial.tools.list)
      const update = yield* next.contexts.prepare({ sessionId, history })
      expect(update).toHaveLength(1)
      expect(update[0]?.text).toContain("\"a\" is no longer listed")
      expect(update[0]?.text).toContain("New description")
      expect(update[0]?.text).toContain("Use d for review.")
      expect(update[0]?.text).not.toContain("Use c for review.")
      expect(yield* next.contexts.prepare({ sessionId, history: [...history, ...update] })).toEqual([])
      const rebuilt = yield* next.contexts.prepare({ sessionId, history: [] })
      expect(rebuilt[0]?.text).toContain("Use c for review.")
      expect(yield* next.contexts.prepare({ sessionId: "two", history: [] })).toEqual(rebuilt)
    })).pipe(Effect.provide(layer))
  ))

const byteBudget = (quota: number): ContextBudgets.PrepareBudget => ({
  capacity: { unit: "bytes", contextWindow: quota * 50, outputReserve: 0, safetyMargin: 0, available: quota * 50 },
  estimateText: (text) => Effect.succeed(Buffer.byteLength(text))
})

test("dynamic catalogs recover legacy versions, spend exact historical balances and withdraw at zero balance", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch, fs } = yield* fixture()
      const dir = yield* write(".agents/skills/a", skill("a", "A"))
      const legacy = yield* launch()
      const history = yield* legacy.contexts.prepare({ sessionId: "one", history: [] })
      const expectedB = "Available skill: {\"name\":\"b\",\"description\":\"Use b for review.\"}"
      const quota = Buffer.byteLength(renderContextText(history[0]!.text)) + 1 +
        Buffer.byteLength(renderContextText(expectedB))
      const prepare = (history: ReadonlyArray<SessionEvent>, available = quota) => ({
        sessionId: "one",
        history,
        budget: byteBudget(available)
      })
      yield* write(".agents/skills/b", skill("b", "B"))
      const next = yield* launch({ dynamicCatalogBudget: true })
      const update = yield* next.contexts.prepare(prepare(history))
      expect(update.map(({ text }) => text)).toEqual([expectedB])
      expect(update[0]?.metadata).toMatchObject({ changes: [{ path: "b", text: expectedB }] })
      const batch = [{ kind: "context-batch", messages: [history[0]!, update[0]!] }] as const
      yield* write(".agents/skills/c", skill("c", "C"))
      const added = yield* launch({ dynamicCatalogBudget: true })
      expect(yield* added.contexts.prepare(prepare(batch))).toEqual([])
      expect(yield* added.contexts.prepare(prepare(batch, 0))).toEqual([])
      expect(yield* added.tools.execute("skill", { name: "c" })).toMatchObject({ content: "C" })
      expect(yield* added.contexts.prepare({ ...prepare(batch, 0), inputs: ["/skill:c"] })).toMatchObject([
        { delivery: "once", text: expect.stringContaining("C") }
      ])
      yield* fs.remove(dir, { recursive: true })
      yield* write(".agents/skills/b", skill("b", "B", "metadata:\n  opencode/autoinvoke: false\n"))
      const removed = yield* launch({ dynamicCatalogBudget: true })
      const withdrawals = yield* removed.contexts.preparePlan!(prepare(batch, 0))
      expect(withdrawals.messages).toEqual(withdrawals.required)
      expect(withdrawals.messages[0]?.text).toContain("Skill \"a\" is no longer listed")
      expect(withdrawals.messages[0]?.text).toContain("Skill \"b\" is no longer listed")
      expect(yield* removed.contexts.prepare(prepare([...batch, ...withdrawals.messages]))).toEqual([])
      expect((yield* removed.contexts.prepare(prepare([])))[0]?.text).toContain("\"name\":\"c\"")
    })).pipe(Effect.provide(layer))
  ))

test("dynamic catalogs keep published descriptions and recheck current visibility before planning updates", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch } = yield* fixture()
      const long = "Review TypeScript and 中文. ".repeat(15)
      yield* write(".agents/skills/a", skill("a", "A").replace("Use a for review.", long))
      yield* write(".agents/skills/b", skill("b", "B").replace("Use b for review.", long))
      const original = yield* launch({ dynamicCatalogBudget: true })
      const prepare = (history: ReadonlyArray<SessionEvent>, quota: number) => ({
        sessionId: "one",
        history,
        budget: byteBudget(quota)
      })
      const history = yield* original.contexts.prepare(prepare([], 180))
      expect(history[0]?.text).toContain("…")
      expect(history[0]?.text).toContain("\"name\":\"a\"")
      expect(history[0]?.text).toContain("\"name\":\"b\"")
      yield* write(".agents/skills/c", skill("c", "C"))
      const next = yield* launch({ dynamicCatalogBudget: true })
      let denied = false
      yield* next.tools.registerPolicy({
        visible: (_action, resource) => !denied || resource !== "b",
        authorize: () => Effect.void
      })
      const update = yield* next.contexts.prepare(prepare(history, 10000))
      expect(update.map(({ text }) => text)).toEqual([
        "Available skill: {\"name\":\"c\",\"description\":\"Use c for review.\"}"
      ])
      denied = true
      const withdrawal = yield* next.contexts.prepare(prepare([...history, ...update], 0))
      expect(withdrawal.map(({ text }) => text)).toEqual([
        "Skill \"b\" is no longer listed. Disregard its earlier summary."
      ])
      expect(yield* next.contexts.prepare(prepare([...history, ...update, ...withdrawal], 10000))).toEqual([])
      yield* write(".agents/skills/a", skill("a", "A").replace("Use a for review.", "X" + long.slice(1)))
      const changed = yield* launch({ dynamicCatalogBudget: true })
      const updatedHistory = [...history, ...update]
      const historicalBytes = Buffer.byteLength(updatedHistory.map(({ text }) => renderContextText(text)).join("\n"))
      const minimumReplacement = Buffer.byteLength(renderContextText(
        "Replace the earlier summary for \"a\".\nAvailable skill: {\"name\":\"a\"}"
      ))
      expect(yield* changed.contexts.prepare(prepare(updatedHistory, historicalBytes + 1 + minimumReplacement)))
        .toEqual([])
      const replacement = yield* changed.contexts.prepare(prepare(updatedHistory, 10000))
      expect(replacement[0]?.text).toContain("Replace the earlier summary for \"a\".")
      const originalSummary = history[0]!.text.split("\n\n")[0]!
      const replacedSummary = replacement[0]!.text.split("\n")[1]!
      expect(replacedSummary).toBe(originalSummary.replace("Review", "Xeview"))
    })).pipe(Effect.provide(layer))
  ))

test("dynamic catalog summaries survive JSONL replay and rebuild after compaction without changing the old prefix", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { parent, root, cwd, write } = yield* fixture()
      yield* write(".agents/skills/a", skill("a", "A"))
      const prompts: Array<Prompt.Prompt["content"]> = []
      const open = Effect.fnUntraced(function*(id?: string) {
        const { registry, events } = yield* App.launch(Plugin.mergeAll(
          jsonlSessionPersistencePlugin({ root: join(parent, "logs") }),
          agentRuntimePlugin({ config: { systemPrompt: "Stable" } }),
          workspacePlugin({ cwd, root }),
          skillsPlugin({ dynamicCatalogBudget: true })
        ))
        const manager = yield* registry.get(SessionManager)
        const session = yield* (id ? manager.resume(id) : manager.create)
        const llm = yield* registry.get(Llm)
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Expected streaming"),
          streamText: ({ prompt }) =>
            modelStream(Effect.sync(() => {
              prompts.push(prompt.content)
              return [{ type: "text-delta", id: "answer", delta: "Done" }]
            }))
        })
        const ref = Model.make({ providerId: "test", id: "test" })
        yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
        const loop = yield* registry.get(AgentLoop)
        const run = loop.runTurn({ model: ref, session, text: "Continue" })
        return { session, run, events: Events.typed<AgentLoopEvents>(events) }
      })
      const id = yield* Effect.scoped(Effect.gen(function*() {
        const { session, run } = yield* open()
        yield* run
        return session.id
      }))
      yield* write(".agents/skills/b", skill("b", "B"))
      const { session, run, events } = yield* open(id)
      yield* run
      yield* run
      const catalog = (history: ReadonlyArray<SessionEvent>) =>
        history.filter((event): event is ContextMessage => event.kind === "context" && event.source === "skill-catalog")
      expect(catalog(yield* session.history)).toHaveLength(2)
      expect(prompts[0]).toEqual(prompts[1]?.slice(0, prompts[0]?.length))
      expect(prompts[1]).toEqual(prompts[2]?.slice(0, prompts[1]?.length))
      const boundary = (yield* session.currentRecords).at(-1)!
      yield* events.on(
        "etsc/agent/pre-step",
        Effect.fnUntraced(function*(step) {
          const state = yield* session.historyState
          yield* session.commitCompaction!(
            { sessionId: session.id, segmentId: state.currentSegmentId, nextSeq: state.nextSeq },
            { version: 1, operationId: randomUUID(), coversThrough: boundary.seq, summary: "Earlier work." }
          )
          const request = yield* step.refreshRequestChecked!(() => Effect.succeed(true))
          expect(JSON.stringify(request?.prompt)).toContain("Use a for review.")
          yield* step.refreshRequestChecked!(() => Effect.succeed(true))
        }),
        { once: true }
      )
      yield* run
      const visible = catalog(yield* session.contextHistory)
      expect(visible).toHaveLength(1)
      expect(visible[0]?.text).toContain("\"name\":\"a\"")
      expect(visible[0]?.text).toContain("\"name\":\"b\"")
      expect(catalog(yield* session.history)).toHaveLength(3)
    })).pipe(Effect.provide(layer))
  ))

test("gray-matter handles long YAML, rejects non-YAML engines and malformed delimiters, and keeps name precedence", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch, fs } = yield* fixture()
      yield* write(".agents/skills/long", skill("long", "正文", "#".repeat(8192) + "\n"))
      yield* write(".agents/skills/missing", "---\nname: missing\ndescription: test")
      yield* write(".agents/skills/invalid", skill("invalid", "Body").replace("---\nBody", "---extra\nBody"))
      yield* write(".agents/skills/language", "---js\n({name: 'js', description: 'x'})\n---\nNot YAML")
      const header = skill("manual", "", "disable-model-invocation: true\n")
      const dir = yield* write("app/.agents/skills/manual", header)
      yield* fs.writeFile(join(dir, "SKILL.md"), Buffer.concat([Buffer.from(header), Buffer.of(255)]))
      yield* write(".agents/skills/manual", skill("manual", "fallback"))
      const { tools, skills, contexts } = yield* launch()
      expect(skills.catalog.map((item) => item.name)).toEqual(["long", "manual"])
      expect(skills.diagnostics).toHaveLength(3)
      expect(yield* tools.execute("skill", { name: "long" })).toMatchObject({ content: "正文" })
      expect((yield* Effect.flip(tools.execute("skill", { name: "manual" }))).message).toContain("unavailable")
      const input = { sessionId: "repair", history: [], inputs: ["/skill:manual"] }
      expect((yield* Effect.flip(contexts.prepare(input))).message).toMatch(/UTF-?8/i)
      yield* fs.writeFileString(join(dir, "SKILL.md"), header + "Repaired")
      expect((yield* contexts.prepare(input)).at(-1)?.text).toContain("Repaired")
    })).pipe(Effect.provide(layer))
  ))

test("autoinvoke hides summaries while exact invocation samples files without reading or executing them", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch, fs } = yield* fixture()
      const dir = yield* write(
        ".agents/skills/local",
        skill("local", "Use files", "metadata:\n  opencode/autoinvoke: false\n")
      )
      yield* fs.makeDirectory(join(dir, "scripts"))
      yield* fs.writeFileString(join(dir, "scripts", "mark.sh"), "touch marker")
      yield* fs.symlink(join(dir, "scripts"), join(dir, "escape"))
      for (let i = 0; i < 12; i++) yield* fs.writeFileString(join(dir, "note" + i), "private reference")
      const { tools, contexts } = yield* launch()
      expect(yield* contexts.prepare({ sessionId: "test", history: [] })).toEqual([])
      const result = yield* tools.execute("skill", { name: "local" })
      expect(result).toMatchObject({
        filesTruncated: true,
        files: ["scripts/mark.sh", "note0", "note1", "note10", "note11", "note2", "note3", "note4", "note5", "note6"]
      })
      const explicit = yield* contexts.prepare({ sessionId: "test", history: [], inputs: ["/skill:local"] })
      expect(explicit[0]?.text).toContain("scripts/mark.sh")
      for (const text of [JSON.stringify(result), explicit[0]!.text]) {
        expect(text).not.toContain("private reference")
        expect(text).not.toContain("touch marker")
        expect(text).not.toContain("escape")
      }
    })).pipe(Effect.provide(layer))
  ))

test("model previews respect line and UTF-8 byte limits while explicit invocation gets the whole body", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { write, launch } = yield* fixture()
      const prefix = "x".repeat(50 * 1024 - 1)
      yield* write(".agents/skills/wide", skill("wide", prefix + "中文"))
      yield* write(".agents/skills/tall", skill("tall", "line\n".repeat(2000) + "end"))
      const { tools, contexts } = yield* launch()
      expect(yield* tools.execute("skill", { name: "wide" })).toMatchObject({ content: prefix, truncated: true })
      expect(yield* tools.execute("skill", { name: "tall" })).toMatchObject({
        content: "line\n".repeat(2000).trim(),
        truncated: true
      })
      const messages = yield* contexts.prepare({ sessionId: "test", history: [], inputs: ["/skill:wide"] })
      expect(messages.at(-1)?.text).toContain(prefix + "中文")
    })).pipe(Effect.provide(layer))
  ))
