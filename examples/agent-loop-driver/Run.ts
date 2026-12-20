import { Agents, Llm, memorySessionPersistencePlugin, Model, plugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Console, Deferred, Effect, Exit, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"

const program = Effect.gen(function*() {
  const host = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), plugin()))
  const agents = yield* host.registry.get(Agents)
  const llm = yield* host.registry.get(Llm)
  const entered = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const blocked = yield* Deferred.make<void>()
  const inputs: Array<string> = []
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Expected streaming requests"),
    streamText: ({ prompt }) =>
      Stream.unwrap(Effect.gen(function*() {
        const last = prompt.content.at(-1)
        assert.ok(last?.role === "user")
        const part = last.content.at(-1)
        assert.ok(part?.type === "text")
        inputs.push(part.text)
        if (part.text === "draft") {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }
        if (part.text === "wait") {
          yield* Deferred.succeed(blocked, undefined)
          return yield* Effect.never
        }
        return Stream.make(
          { type: "text-delta", id: "reply", delta: "reply to " + part.text },
          { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }
        )
      }))
  })
  const ref = Model.make({ providerId: "local", id: "echo" })
  yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
  const agent = yield* agents.create({ model: ref })

  const first = yield* agent.submit("draft")
  yield* Deferred.await(entered)
  const queued = yield* agent.submit("review")
  assert.ok(yield* agent.inbox.update(queued.id, "publish"))
  const steering = yield* agent.steer("shorten")
  const withdrawn = yield* agent.submit("discard")
  yield* agent.inbox.remove(withdrawn.id)
  assert.equal((yield* Effect.flip(withdrawn.await))._tag, "AgentError")
  yield* Deferred.succeed(release, undefined)

  const replies = [yield* first.await, yield* steering.await, yield* queued.await]
  assert.deepEqual(inputs, ["draft", "shorten", "publish"])
  assert.deepEqual(replies, ["reply to shorten", "reply to shorten", "reply to publish"])
  yield* Console.log("Model inputs:", inputs.join(" -> "))
  yield* Console.log("Replies:", replies.join(" | "))

  const waiting = yield* agent.submit("wait")
  yield* Deferred.await(blocked)
  const id = yield* agent.activeTurn
  assert.ok(id)
  const next = yield* agent.submit("continue")
  assert.equal(yield* agent.cancelTurn(id), true)
  assert.ok(Exit.isFailure(yield* Effect.exit(waiting.await)))
  assert.equal(yield* agent.cancelTurn(id), false)
  const reply = yield* next.await
  assert.equal(reply, "reply to continue")
  yield* Console.log("After cancellation:", reply)
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.timeout("15 seconds")))
