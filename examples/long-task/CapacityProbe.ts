import {
  Llm,
  LlmError,
  llmPlugin,
  type LlmRequest,
  Model,
  type Session,
  SessionManager,
  sessionManagerPlugin,
  toPrompt,
  TurnId
} from "@etsc/agent-runtime"
import { ContextCompaction, contextCompactionWithMeter, inputLimits } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { memorySessionPersistencePlugin } from "@etsc/session-persistence"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { Console, Effect, Result } from "effect"
import { FetchHttpClient } from "effect/http"
import { deepSeek } from "../chatbot/DeepSeek.ts"
import { CapacityError, compareCapacity } from "./Capacity.ts"
import { budget } from "./Live.ts"

const limits = { main: 8, summary: 4, timeoutMs: 300000 }
const windowBudget = { contextWindow: 4096, outputReserve: 512 }
const kinds = ["chinese", "typescript", "json", "log"] as const
type Kind = typeof kinds[number]
type Phase = "first" | "summary" | "after-summary"
interface Sample extends Partial<ReturnType<typeof compareCapacity>> {
  kind: Kind
  phase: Phase
  estimate: number
  input: number | undefined
  output: number | undefined
}

const directive = "Inspect the generated sample without quoting it. Reply only OK."
const tools = [{ name: "sample", description: "Read the sample.", inputSchema: { type: "object", properties: {} } }]

// Keep each document syntactically complete. Session records escape quotes and line breaks in summary inputs.
export function corpus(kind: Kind, phase: Phase) {
  const escaped = phase === "summary"
  const limit = escaped ? 12200 : phase === "first" ? 11800 : 7800
  const start = escaped ? 500 : phase === "first" ? 100 : 900
  let bytes = kind === "json" ? 2 : 0
  const lines: Array<string> = []
  for (let i = start;; i++) {
    const value = i * 37 % 101
    const line = kind === "chinese" ?
      `第${i}批样本已入库，质检员抽查了${value}件，复核结果记入当班报告。` :
      kind === "typescript" ?
      `export const total${i} = (items: number[]) => items.reduce((n, x) => n + x, ${value})` :
      kind === "json" ?
      JSON.stringify({ id: i, name: "sample-" + i, count: value, done: i % 2 === 0 }) :
      `2026-01-02T08:${i % 60}:00Z INFO task=${i} count=${value} state=completed duration_ms=${i * 7}`
    const separator = lines.length === 0 ? "" : kind === "json" ? "," : "\n"
    const part = separator + line
    bytes += escaped ? Buffer.byteLength(JSON.stringify(part)) - 2 : Buffer.byteLength(part)
    if (bytes > limit) break
    lines.push(part)
  }
  return kind === "json" ? "[" + lines.join("") + "]" : lines.join("")
}

const seed = Effect.fnUntraced(function*(session: Session, kind: Kind) {
  const old = TurnId.make(crypto.randomUUID())
  yield* session.append({ kind: "turn-started", turnId: old })
  yield* session.append({ kind: "user", text: directive + "\n" + corpus(kind, "summary") })
  yield* session.append({ kind: "assistant", text: "OK" })
  yield* session.append({ kind: "turn-ended", turnId: old, status: "completed" })
  const recent = TurnId.make(crypto.randomUUID())
  const id = "a".repeat(32)
  yield* session.append({ kind: "turn-started", turnId: recent })
  yield* session.append({ kind: "user", text: "Inspect the next sample." })
  yield* session.append({ kind: "assistant", text: "", calls: [{ name: "sample", id, input: {} }] })
  yield* session.append({
    kind: "tool-result",
    name: "sample",
    id,
    result: { kind: "success", value: corpus(kind, "after-summary") }
  })
  yield* session.append({ kind: "assistant", text: "OK" })
  yield* session.append({ kind: "turn-ended", turnId: recent, status: "completed" })
})

export const capacityBudget = (send = globalThis.fetch) => budget(send, limits)

export const runProbe = Effect.fn("capacity.probe")(
  function*(guard: ReturnType<typeof capacityBudget>) {
    const { model, provider } = yield* deepSeek
    const selection = { model: Model.make({ providerId: "probe", id: model }) }
    const { registry } = yield* App.launch(Plugin.mergeAll(llmPlugin(), tokenMeterPlugin()))
    const llm = yield* registry.get(Llm)
    const meter = yield* registry.get(TokenMeter)
    yield* llm.registerProvider(selection.model.providerId, provider)
    const capacity = yield* inputLimits(windowBudget)
    const samples: Array<Sample> = []
    const failed: Array<Kind> = []
    for (const kind of kinds) {
      const measure = Effect.fnUntraced(function*(phase: Phase, request: LlmRequest) {
        const estimate = (yield* meter.measure(request).pipe(
          Effect.mapError((cause) => new LlmError({ message: cause.message, cause }))
        )).total
        const response = yield* llm.generate(request).pipe(
          Effect.provideService(FetchHttpClient.Fetch, guard.transport(phase === "summary" ? "summary" : "main"))
        )
        const input = response.usage.inputTokens.total
        const output = response.usage.outputTokens.total
        samples.push({
          kind,
          phase,
          estimate,
          input,
          output,
          ...(input === undefined ? {} : compareCapacity(capacity, phase, estimate, input))
        })
        return response
      })
      const trial = yield* Effect.result(Effect.scoped(Effect.gen(function*() {
        const app = yield* App.launch(Plugin.mergeAll(
          memorySessionPersistencePlugin(),
          sessionManagerPlugin(),
          Plugin.effect(Llm, function*() {
            return { ...llm, generate: (request: LlmRequest) => measure("summary", request) }
          }),
          Plugin.effect(TokenMeter, function*() {
            return meter
          }),
          contextCompactionWithMeter({
            provider: selection.model.providerId,
            model,
            keepRecentTurns: 1,
            summaryWindow: windowBudget.contextWindow,
            summaryOutputReserve: windowBudget.outputReserve,
            maxCalls: 1
          })
        ))
        const session = yield* (yield* app.registry.get(SessionManager)).create
        const compact = yield* app.registry.get(ContextCompaction)
        yield* measure("first", { ...selection, tools, prompt: directive + "\n" + corpus(kind, "first") })
        yield* seed(session, kind)
        const request = { ...selection, tools, prompt: toPrompt(yield* session.contextHistory) }
        const result = yield* compact.compact(session, request, windowBudget)
        if (result.kind !== "committed") return yield* new CapacityError({ message: "Missing summary" })
        const prompt = toPrompt([...(yield* session.contextHistory), { kind: "user", text: directive }])
        yield* measure("after-summary", { ...selection, tools, prompt })
      })))
      if (Result.isFailure(trial)) failed.push(kind)
    }
    return {
      model,
      windowBudget,
      limits,
      counts: guard.counts,
      statuses: guard.statuses,
      samples,
      failed,
      complete: failed.length === 0 && samples.length === kinds.length * 3 &&
        samples.every((s) => s.input !== undefined)
    }
  },
  Effect.scoped,
  Effect.provide(layer),
  Effect.timeout(limits.timeoutMs)
)

if (import.meta.main) {
  if (!Bun.argv.includes("--live")) throw new Error("Pass --live to send generated samples to DeepSeek")
  const guard = capacityBudget()
  const report = await Effect.runPromise(
    runProbe(guard).pipe(
      Effect.catchCause(() => Effect.succeed({ complete: false, counts: guard.counts, statuses: guard.statuses }))
    )
  )
  await Effect.runPromise(Console.log(JSON.stringify(report, null, 2)))
  if (!report.complete) process.exitCode = 1
}
