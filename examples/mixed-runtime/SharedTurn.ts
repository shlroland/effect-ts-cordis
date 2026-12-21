import { SessionId } from "@deepseek-ai/dsh-session"
import { SessionStore } from "@deepseek-ai/dsh-session-store"
import { Agents, Llm, Model, type ToolEvents } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Cordis, Events } from "@etsc/core"
import { Console, Effect, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"
import { withMixedRuntimeProfile } from "./Profile.ts"

await withMixedRuntimeProfile("dsh", (profile, paths) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot(profile)
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const ctx = yield* Cordis.Context.from(launched)
    const store = ctx.get("sessions")
    assert.ok(store instanceof SessionStore)
    const checks: Array<string> = []
    yield* Events.typed<ToolEvents>(launched.events).on("etsc/tools/pre-execute", ({ name }) =>
      Effect.sync(() => {
        checks.push(name)
      }))
    const finish = { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } } as const
    let requests = 0
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected streaming requests"),
      streamText: ({ tools, prompt }) => {
        requests++
        assert.deepEqual(tools.map(({ name }) => name).sort(), ["load_workspace_dependencies", "uppercase"])
        if (requests === 1) {
          return Stream.make(
            { type: "tool-call", id: "workspace", name: "load_workspace_dependencies", params: {} },
            { type: "tool-call", id: "upper", name: "uppercase", params: { text: "hello" } },
            finish
          )
        }
        const message = prompt.content.at(-1)
        assert.ok(message?.role === "tool")
        assert.ok(JSON.stringify(message).includes("HELLO"))
        assert.ok(JSON.stringify(message).includes(paths.python))
        return Stream.make({ type: "text-delta", id: "answer", delta: "done" }, finish)
      }
    })
    const ref = Model.make({ providerId: "local", id: "scripted" })
    yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
    const agent = yield* agents.create({ model: ref, maxSteps: 2 })
    assert.equal(yield* agent.send("Inspect the workspace and uppercase hello"), "done")
    assert.equal(requests, 2)
    assert.deepEqual(checks, ["load_workspace_dependencies", "uppercase"])
    const session = store.get(SessionId(agent.id))
    assert.ok(session)
    const records = yield* agent.session.records
    assert.deepEqual(records, session.snapshotEvents())
    const results = (yield* agent.session.history).filter((event) => event.kind === "tool-result")
    assert.deepEqual(results.map(({ id, result }) => [id, result.kind]), [
      ["workspace", "success"],
      ["upper", "success"]
    ])
    yield* Console.log("Pre-execute:", checks.join(", "))
    yield* Console.log("Results:", results.map(({ id }) => id).join(", "))
    yield* Console.log("Shared log:", [...new Set(records.map(({ type }) => type))].sort().join(", "))
  }))))
