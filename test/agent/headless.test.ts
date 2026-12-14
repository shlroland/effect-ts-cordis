import { snapshot } from "@etsc/agent-headless"
import { Agents, Llm, memorySessionPersistencePlugin, plugin as runtime } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import { LanguageModel } from "effect/ai"
import { modelStream } from "./model-stream.ts"

test("a headless host reads the running turn and queue without taking ownership of the agent", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), runtime()))
    const agents = yield* app.registry.get(Agents)
    const llm = yield* app.registry.get(Llm)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected streaming"),
      streamText: () =>
        modelStream(Effect.gen(function*() {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return [{ type: "text-delta", id: "reply", delta: "done" }] as const
        }))
    })
    yield* llm.registerProvider("test", () => Effect.succeed(model))
    const agent = yield* agents.create({ provider: "test", model: "test" })
    const first = yield* agent.submit("first")
    yield* Deferred.await(entered)
    const next = yield* agent.submit("next")
    const running = yield* snapshot(agent)
    expect(running.sessionId).toBe(agent.id)
    expect(running.activeTurn).toBeDefined()
    expect(running.inbox.map(({ id }) => id)).toEqual([next.id])
    expect(running.history).toMatchObject([{ kind: "user", text: "first" }])

    yield* Deferred.succeed(release, undefined)
    expect(yield* first.await).toBe("done")
    expect(yield* next.await).toBe("done")
    const idle = yield* snapshot(agent)
    expect(idle.activeTurn).toBeUndefined()
    expect(idle.inbox).toEqual([])
    expect(idle.history).toEqual(yield* agent.session.history)
    yield* agent.dispose
    expect((yield* Effect.flip(snapshot(agent)))._tag).toBe("AgentError")
  }))))
