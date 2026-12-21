import {
  AgentLoop,
  ContextMessages,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin as runtime,
  repeatToolReminderPlugin,
  type SessionEvent,
  SessionManager,
  Tools
} from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { LanguageModel } from "effect/ai"
import { modelStream } from "./model-stream.ts"

test("repeat reminders reach the next request at 3, 5 and 8 without stopping the turn", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { registry } = yield* App.launch(
      Plugin.mergeAll(memorySessionPersistencePlugin(), runtime(), repeatToolReminderPlugin())
    )
    const session = yield* (yield* registry.get(SessionManager)).create
    const loop = yield* registry.get(AgentLoop)
    const llm = yield* registry.get(Llm)
    const tools = yield* registry.get(Tools)
    let calls = 0
    yield* tools.register({
      name: "probe",
      description: "Probe",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () =>
        Effect.sync(() => {
          calls++
          return "same"
        })
    })
    const counts: Array<number> = []
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected streaming"),
      streamText: ({ prompt }) =>
        modelStream(Effect.sync(() => {
          counts.push(JSON.stringify(prompt.content).match(/consecutive calls/g)?.length ?? 0)
          return counts.length <= 9 ?
            [{ type: "tool-call", id: String(counts.length), name: "probe", params: {} }]
            : [{ type: "text-delta", id: "answer", delta: "Done" }]
        }))
    })
    const ref = Model.make({ providerId: "test", id: "test" })
    yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
    expect(
      yield* loop.runTurn({ session, model: ref, text: "Run", maxSteps: 10 })
    ).toBe("Done")
    expect(calls).toBe(9)
    expect(counts).toEqual([0, 0, 0, 1, 1, 2, 2, 2, 3, 3])
  })))
})

test("compare consecutive calls in declaration order, resetting on input and result changes", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { registry } = yield* App.launch(
      Plugin.mergeAll(memorySessionPersistencePlugin(), runtime(), repeatToolReminderPlugin({ thresholds: [2, 3] }))
    )
    const contexts = yield* registry.get(ContextMessages)
    const prepare = (history: Array<SessionEvent>, inputs?: Array<string>) =>
      contexts.prepare({ sessionId: "test", history, ...(inputs ? { inputs } : {}) })
    const batch = (...values: Array<string>): Array<SessionEvent> => [
      {
        kind: "assistant",
        text: "",
        calls: values.map((_, i) => ({ id: String(i), name: "probe", input: i % 2 ? { x: 1, y: 2 } : { y: 2, x: 1 } }))
      },
      ...values.map((message, i): SessionEvent => ({
        kind: "tool-result",
        id: String(i),
        name: "probe",
        result: { kind: "failure", message }
      })).reverse()
    ]
    const changedInput: SessionEvent = {
      kind: "assistant",
      text: "",
      calls: [{ id: "0", name: "probe", input: { x: 2, y: 1 } }]
    }
    expect(yield* prepare([...batch("error"), changedInput, ...batch("error").slice(1)], [])).toHaveLength(0)
    const history = [...batch("changed", "error", "error"), ...batch("error")]
    expect(yield* prepare(history, [])).toMatchObject([{
      source: "repeat-tool-reminder",
      text: expect.stringContaining("3 consecutive")
    }])
    expect(yield* prepare(batch("error", "error", "error"), [])).toHaveLength(1)
    expect(yield* prepare([...history, ...batch("error")], [])).toHaveLength(0)
    expect(yield* prepare([...history, ...batch("changed")], [])).toHaveLength(0)
    expect(yield* prepare(history, ["steer"])).toHaveLength(0)
    expect(yield* prepare([...history, { kind: "user", text: "new" }, ...batch("error")], [])).toHaveLength(0)
    expect(yield* prepare(history)).toHaveLength(0)
  })))
})
