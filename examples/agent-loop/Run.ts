import {
  type AgentLoopEvents,
  Agents,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin,
  Tools
} from "@etsc/agent-runtime"
import { App, Events, Plugin } from "@etsc/core"
import { Console, Deferred, Effect, Exit, Schema, Stream } from "effect"
import { AiError, LanguageModel } from "effect/ai"
import assert from "node:assert/strict"

const run = Effect.fn("runScenario")(function*(scenario: "early" | "tool" | "late") {
  const host = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), plugin()))
  const agents = yield* host.registry.get(Agents)
  const llm = yield* host.registry.get(Llm)
  const tools = yield* host.registry.get(Tools)
  const events = Events.typed<AgentLoopEvents>(host.events)
  const executed = yield* Deferred.make<void>()
  let steps = 0
  let requests = 0
  let retries = 0
  let writes = 0
  yield* events.on("etsc/agent/pre-step", () =>
    Effect.sync(() => {
      steps++
    }))
  yield* events.on("etsc/agent/request-error", () =>
    Effect.sync(() => {
      retries++
      return "retry"
    }))
  yield* tools.register({
    name: "save_note",
    description: "Count a simulated write",
    inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
    run: () =>
      Effect.gen(function*() {
        writes++
        yield* Deferred.succeed(executed, undefined)
        return "saved"
      })
  })
  const failure = new AiError.AiError({
    module: "demo",
    method: "streamText",
    reason: new AiError.InvalidRequestError({ description: "Simulated failure" })
  })
  const finish = { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } } as const
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Expected a streaming request"),
    streamText: ({ prompt }) => {
      requests++
      if (requests === 1) {
        if (scenario === "early") return Stream.fail(failure)
        const call = Stream.make({ type: "tool-call" as const, id: "save-1", name: "save_note", params: {} })
        return call.pipe(Stream.concat(
          Stream.fromEffect(Deferred.await(executed)).pipe(
            Stream.flatMap(() => scenario === "late" ? Stream.fail(failure) : Stream.make(finish))
          )
        ))
      }
      if (scenario === "tool") assert.ok(JSON.stringify(prompt).includes("saved"))
      return Stream.make({ type: "text-delta", id: "reply", delta: "done" }, finish)
    }
  })
  const ref = Model.make({ providerId: "local", id: "demo" })
  yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
  const agent = yield* agents.create({ model: ref })
  const result = yield* Effect.exit(agent.send("Save a note"))
  const counts = [steps, requests, retries, writes]
  assert.deepEqual(counts, scenario === "early" ? [1, 2, 1, 0] : scenario === "tool" ? [2, 2, 0, 1] : [1, 1, 0, 1])
  assert.equal(Exit.isFailure(result), scenario === "late")
  assert.equal((yield* agent.session.history).filter((event) => event.kind === "user").length, 1)
  yield* Console.log(scenario, ...counts, result._tag)
})

const program = Effect.gen(function*() {
  yield* Console.log("scenario steps requests retries writes result")
  for (const scenario of ["early", "tool", "late"] as const) {
    yield* Effect.scoped(run(scenario)).pipe(Effect.timeout("10 seconds"))
  }
})

await Effect.runPromise(program)
