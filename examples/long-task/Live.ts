import { AgentEvents, compactionRecord, Llm, llmPlugin, type LlmRequest, type ModelStep } from "@etsc/agent-runtime"
import { SummaryBudget } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { Console, Effect, Result, Stream } from "effect"
import type { Response as AiResponse } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { deepSeek } from "../chatbot/DeepSeek.ts"
import { fixture, openTask, task, toolActivity } from "./Task.ts"

const limits = { main: 30, summary: 8, timeoutMs: 300000 }
type Kind = "main" | "summary"

export function budget(send = globalThis.fetch, caps = limits) {
  const statuses: Array<number> = []
  const counts = { main: 0, summary: 0 }
  const deadline = performance.now() + caps.timeoutMs
  const transport = (kind: Kind): typeof fetch =>
    Object.assign(
      async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const left = Math.ceil(deadline - performance.now())
        if (left <= 0 || counts[kind] >= caps[kind]) throw new Error("Long task request budget exhausted")
        counts[kind]++
        const timeout = AbortSignal.timeout(left)
        const response = await send(url, {
          ...init,
          redirect: "error",
          signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
        })
        statuses.push(response.status)
        return response
      },
      { preconnect: send.preconnect }
    )
  return { counts, transport, statuses }
}

interface Sample {
  kind: Kind
  source: string
  full: number
  estimate: number
  measured: number
  cacheRead?: number
  input?: number
  output?: number
  ms: number
  budget?: SummaryBudget
  summaryBytes?: number
  inputHasTicket: boolean
  summaryHasTicket?: boolean
  requested?: number
  finishReason?: string
}

export const runLive = Effect.fn("longTask.live")(
  function*(guard: ReturnType<typeof budget>) {
    const { provider, model } = yield* deepSeek
    const project = yield* fixture()
    const { registry } = yield* App.launch(Plugin.mergeAll(llmPlugin(), tokenMeterPlugin()))
    const llm = yield* registry.get(Llm)
    const meter = yield* registry.get(TokenMeter)
    const samples: Array<Sample> = []
    let current: ModelStep | undefined
    let requested = 0
    const start = Effect.fnUntraced(function*(kind: Kind, request: LlmRequest) {
      const report = yield* meter.breakdown(request, kind === "main" ? current?.previousUsage : undefined).pipe(
        Effect.orDie
      )
      const sample: Sample = {
        kind,
        source: report.measurement.source,
        full: report.fullEstimate,
        inputHasTicket: JSON.stringify(request.prompt).includes(project.ticket),
        estimate: report.measurement.total,
        measured: report.measurement.measured,
        ms: 0
      }
      const summaryBudget = yield* SummaryBudget
      if (summaryBudget) sample.budget = summaryBudget
      const before = requested
      samples.push(sample)
      const begin = performance.now()
      return (usage: AiResponse.Usage, reason: string, summary?: string) => {
        if (kind === "main") sample.requested = requested - before
        sample.finishReason = reason
        if (summary !== undefined) {
          sample.summaryBytes = new TextEncoder().encode(summary.trim()).length
          sample.summaryHasTicket = summary.includes(project.ticket)
        }
        sample.ms = Math.round(performance.now() - begin)
        if (usage.inputTokens.total !== undefined) sample.input = usage.inputTokens.total
        // The Responses adapter also returns zero when cache details are absent.
        if (usage.inputTokens.cacheRead) sample.cacheRead = usage.inputTokens.cacheRead
        if (usage.outputTokens.total !== undefined) sample.output = usage.outputTokens.total
      }
    })
    const service: typeof Llm.Service = {
      registerProvider: llm.registerProvider,
      listModels: llm.listModels,
      generate: Effect.fnUntraced(function*(request) {
        const finish = yield* start("summary", request)
        const response = yield* llm.generate(request).pipe(
          Effect.provideService(FetchHttpClient.Fetch, guard.transport("summary"))
        )
        finish(response.usage, response.finishReason, response.text)
        return response
      }),
      stream: (request) =>
        Stream.unwrap(Effect.map(start("main", request), (finish) =>
          llm.stream(request).pipe(
            Stream.provideService(FetchHttpClient.Fetch, guard.transport("main")),
            Stream.tap((part) =>
              Effect.sync(() => {
                if (part.type === "tool-call" && !part.providerExecuted) requested++
                if (part.type === "finish") finish(part.usage, part.reason)
              })
            )
          )))
    }
    const { app, agent } = yield* openTask(project, provider, { service, mode: "compact", model, maxSteps: 30 })
    yield* app.events.on(AgentEvents.PreStep, (step) =>
      Effect.sync(() => {
        current = step
      }))
    const result = yield* agent.send(task).pipe(Effect.result)
    const reply = Result.isSuccess(result) ? result.success : ""
    const grade = yield* project.grade(reply)
    const records = yield* agent.session.records
    const commits = records.filter((r) => r.type === compactionRecord).length
    return {
      model,
      version: 3,
      tools: { requested, ...toolActivity(records) },
      estimate: "tokens",
      limits,
      reply,
      statuses: guard.statuses,
      counts: guard.counts,
      commits,
      ...grade,
      taskSuccess: grade.success,
      success: grade.success && commits > 0,
      actions: project.actions,
      samples,
      outcome: Result.isSuccess(result)
        ? "finished"
        : "reason" in result.failure
        ? result.failure.reason ?? result.failure._tag
        : result.failure._tag
    }
  },
  Effect.scoped,
  Effect.provide(layer)
)

if (import.meta.main) {
  if (!process.argv.includes("--live")) throw new Error("Pass --live to send the generated task to DeepSeek")
  const guard = budget()
  const report = await Effect.runPromise(
    runLive(guard).pipe(
      Effect.timeout(limits.timeoutMs),
      Effect.catchCause(() =>
        Effect.succeed({ success: false, counts: guard.counts, outcome: "Live run failed or timed out" })
      )
    )
  )
  await Effect.runPromise(Console.log(JSON.stringify(report, null, 2)))
  if (!report.success) process.exitCode = 1
}
