import { Agents, Llm, memorySessionPersistencePlugin, Model, plugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Console, Effect, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"

const program = Effect.scoped(Effect.gen(function*() {
  const graph = Plugin.mergeAll(memorySessionPersistencePlugin(), plugin())
  const host = yield* App.launch(graph)
  const agents = yield* host.registry.get(Agents)
  const llm = yield* host.registry.get(Llm)
  const selection = { model: Model.make({ providerId: "local", id: "counter" }) }
  const first = yield* agents.create(selection)
  const second = yield* agents.create(selection)
  assert.notEqual(first.id, second.id)
  assert.equal((yield* agents.list).length, 2)
  yield* Console.log("Active agents:", (yield* agents.list).length)

  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Expected a streaming request"),
    streamText: ({ prompt }) => {
      const count = prompt.content.filter((message) => message.role === "user").length
      return Stream.make(
        { type: "text-delta", id: "reply", delta: String(count) },
        { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }
      )
    }
  })
  yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))

  const replies = [yield* first.send("one"), yield* first.send("two"), yield* second.send("three")]
  assert.deepEqual(replies, ["1", "2", "1"])
  yield* Console.log("User messages in A, A, B:", replies.join(", "))

  yield* first.dispose
  assert.equal(yield* agents.get(first.id), undefined)
  assert.equal(yield* agents.get(second.id), second)
  yield* Console.log("Active agents after closing A:", (yield* agents.list).length)

  const resumed = yield* agents.create({ ...selection, sessionId: first.id })
  assert.notEqual(resumed, first)
  assert.equal(resumed.id, first.id)
  const reply = yield* resumed.send("four")
  assert.equal(reply, "3")
  yield* Console.log("User messages after resuming A:", reply)
}))

await Effect.runPromise(program)
