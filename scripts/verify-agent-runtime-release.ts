import { attach, snapshot } from "@etsc/agent-headless"
import { Approval, type ApprovalRequest, Permission, PermissionEvents } from "@etsc/agent-permissions"
import * as Runtime from "@etsc/agent-runtime"
import { AgentEvents, AgentLoop } from "@etsc/agent-runtime/agent-loop"
import { Agents, RuntimeEvent } from "@etsc/agent-runtime/agents"
import { Llm } from "@etsc/agent-runtime/llm"
import { SessionManager } from "@etsc/agent-runtime/session"
import { SystemPrompt } from "@etsc/agent-runtime/system-prompt"
import { ToolEvents, Tools } from "@etsc/agent-runtime/tools"
import { boot } from "@etsc/app-boot"
import { ContextCompaction } from "@etsc/context-compaction"
import type { Events } from "@etsc/core"
import { plugin as jsonl } from "@etsc/session-persistence-jsonl"
import { TokenMeter } from "@etsc/token-meter"
import { Effect, Schema, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

export function checkPermissionEvents(events: Events.Events): void {
  void events.on(PermissionEvents.ApprovalRequested, (request: ApprovalRequest) => Effect.log(request.id))
  void events.on("etsc/approval/resolved", ({ outcome }) => Effect.log(outcome))
  void events.on("etsc/permission/decision", ({ actions }) => Effect.log(actions))
  // @ts-expect-error An approval resolution must include an outcome.
  void events.emit(PermissionEvents.ApprovalResolved, { id: "missing-outcome" })
  // @ts-expect-error A notification listener cannot fail.
  void events.on("etsc/approval/requested", () => Effect.fail("wrong error"))
}

assert.equal(Runtime.AgentLoop, AgentLoop)
assert.equal(Runtime.AgentEvents, AgentEvents)
assert.equal(Runtime.ToolEvents, ToolEvents)
assert.equal(PermissionEvents.Decision, "etsc/permission/decision")
assert.equal(Runtime.Agents, Agents)
assert.equal(Runtime.RuntimeEvent, RuntimeEvent)
assert.equal(Runtime.Llm, Llm)
assert.equal(Runtime.SessionManager, SessionManager)
assert.equal(Runtime.SystemPrompt, SystemPrompt)
assert.equal(Runtime.Tools, Tools)
assert.equal(typeof jsonl, "function")

const plugins = ["tools", "llm", "system-prompt", "session", "agent-loop", "agents"]
for (const layout of ["bundle", "toml", "dsh"] as const) {
  const dir = join(import.meta.dir, layout)
  await mkdir(dir)
  await writeFile(join(dir, "package.json"), "{}\n")
  const config = { systemPrompt: "Packaged system prompt" }
  const entries = layout === "bundle"
    ? [{ id: "runtime", name: "@etsc/agent-runtime", config }]
    : plugins.map((id) => ({ id, name: `@etsc/agent-runtime/${id}`, ...(id === "system-prompt" ? { config } : {}) }))
  const profile = [...entries, { id: "persistence", name: "@etsc/session-persistence" }]
  if (layout === "toml") profile.push({ id: "permissions", name: "@etsc/agent-permissions" })
  if (layout === "bundle") profile.push({ id: "meter", name: "@etsc/token-meter" })
  if (layout === "dsh") {
    await writeFile(join(dir, "cordis.yml"), JSON.stringify(profile))
  } else {
    const sections = profile.map((entry) =>
      `[[plugins]]\nid = "${entry.id}"\nname = "${entry.name}"\n` +
      ("config" in entry ? `config = { systemPrompt = "${config.systemPrompt}" }\n` : "")
    )
    if (layout === "toml") {
      sections.push(`[[plugins]]
id = "compaction"
name = "@etsc/context-compaction"
[plugins.config]
provider = "probe"
model = "probe"
summaryWindow = 16384
summaryOutputReserve = 2048`)
    }
    await writeFile(join(dir, "profile.toml"), sections.join("\n"))
  }
  const installAnchor = join(import.meta.dir, "package.json")
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* layout === "dsh"
      ? boot({ profileDir: dir, installAnchor, format: "dsh", dshHome: join(dir, "home") })
      : boot({ profileDir: dir, installAnchor })
    const llm = yield* launched.registry.get(Llm)
    const agents = yield* launched.registry.get(Agents)
    const tools = yield* launched.registry.get(Tools)
    if (layout !== "dsh") {
      const meter = yield* launched.registry.get(TokenMeter)
      assert.equal(meter.unit, "tokens")
      assert.equal(yield* meter.estimate("中文"), 2)
      if (layout === "toml") yield* launched.registry.get(ContextCompaction)
    }
    yield* tools.register({
      name: "uppercase",
      description: "Convert text to uppercase",
      inputSchema: Schema.toStandardSchemaV1(Schema.String),
      run: (input) => Effect.succeed(input.toUpperCase())
    })
    if (layout === "toml") {
      yield* launched.registry.get(Permission)
      assert.match((yield* Effect.flip(tools.execute("uppercase", "packaged"))).message, /Approval unavailable/)
    } else {
      assert.equal(yield* tools.execute("uppercase", "packaged"), "PACKAGED")
    }
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected streaming"),
      streamText: ({ prompt }) => {
        assert(JSON.stringify(prompt).includes(config.systemPrompt))
        return Stream.make({ type: "text-delta", id: "reply", delta: "Packaged reply" })
      }
    })
    const ref = Runtime.Model.make({ providerId: "probe", id: "probe" })
    yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
    const agent = yield* agents.create({ model: ref })
    const connection = yield* attach(
      agent,
      layout === "toml" ? { approval: yield* launched.registry.get(Approval) } : {}
    )
    if (layout === "toml") {
      assert.ok(connection.approvals)
      assert.deepEqual(connection.approvals.initial, [])
      assert.equal(yield* connection.approvals.respond("missing", "allow-once"), false)
    } else {
      assert.equal(connection.approvals, undefined)
    }
    assert.equal(connection.initial.sessionId, agent.id)
    assert.equal(yield* agent.send("Hello"), "Packaged reply")
    const state = yield* snapshot(agent)
    assert.equal(state.sessionId, agent.id)
    assert.equal(state.activeTurn, undefined)
    assert.equal(state.history.at(-1)?.kind, "assistant")
    assert.equal(state.recovery, "versioned")
    assert.deepEqual(state.pendingTools, [])
    assert.ok(Schema.is(Runtime.SessionPosition)(state.position))
    assert.ok(state.version > connection.initial.version)
    yield* agent.dispose
    const events = yield* Stream.runCollect(connection.events)
    const decoded = events.map((event) => Schema.decodeUnknownSync(RuntimeEvent)(event))
    const delta = decoded.find((event) => event.kind === "text-delta")
    assert.ok(delta)
    assert.ok(
      decoded.some((event) =>
        event.kind === "turn-ended" && event.status === "completed" && event.turnId === delta.turnId
      )
    )
    assert.deepEqual(decoded.find((event) => event.kind === "turn-ended")?.position, state.position)
    assert.equal(delta.text, "Packaged reply")
    assert.equal(delta.sessionId, agent.id)
  })))
  process.stdout.write(`Packaged runtime verified with ${layout} profile\n`)
}
