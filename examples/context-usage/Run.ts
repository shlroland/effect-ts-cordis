import {
  AgentEvents,
  AgentLoop,
  compactionRecord,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin as runtime,
  SessionError,
  SessionManager,
  Tools
} from "@etsc/agent-runtime"
import { contextCompactionPlugin } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { TokenMeter, type UsageItem } from "@etsc/token-meter"
import { Console, Effect, Schema, Stream } from "effect"
import { LanguageModel, type Prompt } from "effect/ai"

const usage = { inputTokens: {}, outputTokens: {} }

interface SampleOptions {
  readonly inspect?: boolean
  readonly count?: number
  readonly toolResultPreviewBytes?: number
  readonly intraTurn?: boolean
  readonly summaryWindow?: number
  readonly onSend?: (prompt: Prompt.Prompt) => void
}

export const sample = Effect.fn("sample")(
  function*(
    bytes: number,
    { inspect = true, count = 8, toolResultPreviewBytes, intraTurn = false, summaryWindow = 4000, onSend }:
      SampleOptions = {}
  ) {
    const { registry, events } = yield* App.launch(Plugin.mergeAll(
      memorySessionPersistencePlugin(),
      runtime(),
      contextCompactionPlugin({
        provider: "demo",
        model: "summary",
        summaryWindow,
        intraTurn,
        summaryOutputReserve: 300,
        ...(toolResultPreviewBytes === undefined ? {} : { toolResultPreviewBytes }),
        automatic: { contextWindow: 16384, outputReserve: 2048 }
      })
    ))
    const meter = yield* registry.get(TokenMeter)
    const output = "a".repeat(bytes)
    const steps: Array<
      { total: number; results: number; largest: UsageItem | undefined; previews: ReadonlyArray<string> }
    > = []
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
          const previews = [...(step.sources?.resultSeqs?.keys() ?? [])].filter((part) => part.result !== output).map((
            part
          ) => part.id)
          steps.push({ total: report.measurement.total, results, largest, previews })
        }),
        { prepend: toolResultPreviewBytes === undefined }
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
          return output
        })
    })
    const llm = yield* registry.get(Llm)
    const ref = Model.make({ providerId: "demo", id: "chat" })
    yield* llm.registerProvider(ref.providerId, () =>
      LanguageModel.make({
        generateText: () =>
          Effect.sync(() => {
            summaries++
            return [{ type: "text", text: "Earlier progress" }, { type: "finish", reason: "stop", usage }]
          }),
        streamText: ({ prompt }) => {
          onSend?.(prompt)
          return ++requests <= count
            ? Stream.make(
              { type: "tool-call", id: `call-${requests}`, name: "sample", params: {} },
              { type: "finish", reason: "tool-calls", usage }
            )
            : Stream.make({ type: "text-delta", id: "reply", delta: "Done" }, { type: "finish", reason: "stop", usage })
        }
      }))
    const session = yield* (yield* registry.get(SessionManager)).create
    const loop = yield* registry.get(AgentLoop)
    const outcome = yield* loop.runTurn({ session, model: ref, text: `Sample ${count} times` })
      .pipe(
        Effect.catchIf(
          (error) => "reason" in error && error.reason === "context-overflow",
          () => Effect.succeed("context-overflow")
        )
      )
    const commits = (yield* session.records).filter((record) => record.type === compactionRecord).length
    return { bytes, requests, executions, summaries, commits, outcome, steps }
  },
  Effect.scoped
)

if (import.meta.main) {
  await Effect.runPromise(Effect.gen(function*() {
    for (const [bytes, limit] of [[128, undefined], [128, 384], [18432, undefined], [18432, 384]] as const) {
      const { steps, ...run } = yield* sample(bytes, limit === undefined ? {} : { toolResultPreviewBytes: limit })
      yield* Console.log({ ...run, previewBytes: limit ?? "off" })
      for (const [index, { total, results, largest, previews }] of steps.entries()) {
        const id = largest?.kind === "tool-result" ? largest.callId : "-"
        yield* Console.log(
          `Step ${index + 1}   total ${total}   tool results ${results}   largest ${id} (${
            largest?.estimated ?? 0
          })   previews ${previews.join(",") || "-"}`
        )
      }
    }
    for (const [intraTurn, summaryWindow] of [[false, 4000], [true, 4000], [true, 32768]] as const) {
      const options = { count: 24, toolResultPreviewBytes: 2048, intraTurn, summaryWindow }
      const { steps, ...run } = yield* sample(18432, options)
      yield* Console.log({ ...options, ...run, largestRequest: Math.max(...steps.map((step) => step.total)) })
    }
  }))
}
