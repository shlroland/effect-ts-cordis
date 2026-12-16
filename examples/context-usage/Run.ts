import {
  AgentEvents,
  AgentLoop,
  Llm,
  memorySessionPersistencePlugin,
  plugin as runtime,
  SessionError,
  SessionManager,
  Tools
} from "@etsc/agent-runtime"
import { contextCompactionPlugin } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { TokenMeter, type UsageItem } from "@etsc/token-meter"
import { Console, Effect, Schema, Stream } from "effect"
import { LanguageModel } from "effect/ai"

const usage = { inputTokens: {}, outputTokens: {} }

export const sample = Effect.fn("sample")(function*(bytes: number, inspect = true) {
  const { registry, events } = yield* App.launch(Plugin.mergeAll(
    memorySessionPersistencePlugin(),
    runtime(),
    contextCompactionPlugin({
      provider: "demo",
      model: "summary",
      summaryWindow: 4000,
      summaryOutputReserve: 300,
      automatic: { contextWindow: 16384, outputReserve: 2048 }
    })
  ))
  const meter = yield* registry.get(TokenMeter)
  const steps: Array<{ total: number; results: number; largest: UsageItem | undefined }> = []
  if (inspect) {
    yield* events.on(
      AgentEvents.PreStep,
      Effect.fnUntraced(function*(step) {
        const report = yield* meter.breakdown(step.request, step.previousUsage, step.sources).pipe(
          Effect.mapError((error) => new SessionError({ message: error.message }))
        )
        let results = 0
        let largest: UsageItem | undefined
        for (const item of report.items) {
          if (item.kind !== "tool-result") continue
          results += item.estimated
          if (!largest || item.estimated > largest.estimated) largest = item
        }
        steps.push({ total: report.measurement.total, results, largest })
      }),
      { prepend: true }
    )
  }

  let executions = 0
  let requests = 0
  let summaries = 0
  const tools = yield* registry.get(Tools)
  yield* tools.register({
    name: "sample",
    description: "Return sample text",
    inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
    run: () =>
      Effect.sync(() => {
        executions++
        return "a".repeat(bytes)
      })
  })
  const llm = yield* registry.get(Llm)
  yield* llm.registerProvider("demo", () =>
    LanguageModel.make({
      generateText: () =>
        Effect.sync(() => {
          summaries++
          return [{ type: "text", text: "Earlier progress" }, { type: "finish", reason: "stop", usage }]
        }),
      streamText: () =>
        ++requests <= 8
          ? Stream.make(
            { type: "tool-call", id: `call-${requests}`, name: "sample", params: {} },
            { type: "finish", reason: "tool-calls", usage }
          )
          : Stream.make({ type: "text-delta", id: "reply", delta: "Done" }, { type: "finish", reason: "stop", usage })
    }))
  const session = yield* (yield* registry.get(SessionManager)).create
  const loop = yield* registry.get(AgentLoop)
  const outcome = yield* loop.runTurn({ session, provider: "demo", model: "chat", text: "Sample 8 times" }).pipe(
    Effect.catchIf(
      (error) => "reason" in error && error.reason === "context-overflow",
      () => Effect.succeed("context-overflow")
    )
  )
  return { bytes, requests, executions, summaries, outcome, steps }
}, Effect.scoped)

if (import.meta.main) {
  await Effect.runPromise(Effect.gen(function*() {
    for (const bytes of [128, 4096]) {
      const { steps, ...run } = yield* sample(bytes)
      yield* Console.log(run)
      for (const [index, { total, results, largest }] of steps.entries()) {
        const id = largest?.kind === "tool-result" ? largest.callId : "-"
        yield* Console.log(
          `Step ${index + 1}   total ${total}   tool results ${results}   largest ${id} (${largest?.estimated ?? 0})`
        )
      }
    }
  }))
}
