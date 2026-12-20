import { Agents, Llm, memorySessionPersistencePlugin, Model, plugin, type ToolEvents, Tools } from "@etsc/agent-runtime"
import { App, Events, Plugin } from "@etsc/core"
import { Console, Deferred, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"

const program = Effect.gen(function*() {
  const host = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), plugin()))
  const tools = yield* host.registry.get(Tools)
  const agents = yield* host.registry.get(Agents)
  const llm = yield* host.registry.get(Llm)
  const checking = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const writes: Array<string> = []
  const register = (workspace: string) =>
    tools.register({
      name: "save_note",
      description: "Save in " + workspace,
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ text: Schema.String })),
      run: ({ text }) =>
        Effect.sync(() => {
          writes.push(workspace + "/" + text)
          return "saved"
        })
    })
  const owner = yield* Scope.fork(yield* Effect.scope)
  yield* register("A").pipe(Scope.provide(owner))
  yield* Events.typed<ToolEvents>(host.events).on("etsc/tools/pre-execute", ({ turn }) =>
    turn?.callId === "old"
      ? Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(resume)))
      : Effect.void)

  let step = 0
  const finish = { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } } as const
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Expected streaming requests"),
    streamText: ({ prompt, tools }) => {
      step++
      assert.equal(tools[0]?.description, step === 1 ? "Save in A" : "Save in B")
      if (step === 2) {
        assert.ok(JSON.stringify(prompt).includes("no longer available"))
        assert.deepEqual(writes, [])
      }
      if (step === 3) {
        assert.ok(JSON.stringify(prompt).includes("saved"))
        return Stream.make({ type: "text-delta", id: "reply", delta: "done" }, finish)
      }
      const id = step === 1 ? "old" : "new"
      return Stream.make({ type: "tool-call", id, name: "save_note", params: { text: id } }, finish)
    }
  })
  const ref = Model.make({ providerId: "local", id: "demo" })
  yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
  const agent = yield* agents.create({ model: ref, maxSteps: 3 })
  const task = yield* Effect.forkChild(agent.send("Save a note"))
  yield* Deferred.await(checking)
  yield* Scope.close(owner, Exit.void)
  yield* register("B")
  yield* Deferred.succeed(resume, undefined)
  assert.equal(yield* Fiber.join(task), "done")
  assert.deepEqual(writes, ["B/new"])
  const results = (yield* agent.session.history).filter((event) => event.kind === "tool-result")
  assert.deepEqual(results.map(({ id, result }) => [id, result.kind]), [["old", "failure"], ["new", "success"]])
  for (const { id, result } of results) yield* Console.log(id, result.kind)
  yield* Console.log("Writes:", writes.join(", "))
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.timeout("10 seconds")))
