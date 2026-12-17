import { inputLimits } from "@etsc/context-compaction"
import { App } from "@etsc/core"
import { layer } from "@etsc/loader"
import { type TokenMeasurement, TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { Console, Effect } from "effect"
import { projectedInput } from "./Capacity.ts"
import { runOffline } from "./Offline.ts"
import { factors } from "./Reserve.ts"
import { compactBudget } from "./Task.ts"

type Factor = typeof factors[number]

// This adapter is private to the offline compaction plugin. Summary output checks still use the raw text meter.
function reserveMeter(meter: typeof TokenMeter.Service, factor: Factor) {
  const reserve = (value: TokenMeasurement): TokenMeasurement => {
    const total = projectedInput(value.measured, value.estimated, factor)
    return { ...value, total, estimated: total - value.measured }
  }
  let hybrid = false
  const service: typeof TokenMeter.Service = {
    ...meter,
    measure: (request, baseline) =>
      Effect.map(meter.measure(request, baseline), (value) => {
        if (value.source === "hybrid") hybrid = true
        return reserve(value)
      }),
    breakdown: (request, baseline, sources) =>
      Effect.map(meter.breakdown(request, baseline, sources), (report) => {
        const fullEstimate = projectedInput(0, report.fullEstimate, factor)
        return {
          ...report,
          measurement: reserve(report.measurement),
          fullEstimate,
          difference: report.difference + fullEstimate - report.fullEstimate
        }
      })
  }
  return { service, usedPrefix: () => hybrid }
}

export const reserveTask = Effect.fn("reserveTask")(
  function*(factor: Factor, summaryWindow: number, logCost?: number) {
    const { registry } = yield* App.launch(tokenMeterPlugin())
    const meter = reserveMeter(yield* registry.get(TokenMeter), factor)
    const run = yield* runOffline({
      mode: "compact",
      summaryWindow,
      compactionMeter: meter.service,
      ...(logCost === undefined ? {} : { logCost })
    })
    const { available } = yield* inputLimits(compactBudget)
    return {
      factor,
      summaryWindow,
      logCost: logCost ?? "unreported",
      usedPrefix: meter.usedPrefix(),
      requests: run.report.requests,
      summaries: run.report.summaries,
      chunks: run.stages.filter((s) => s === "chunk").length,
      merges: run.stages.filter((s) => s === "merge").length,
      commits: run.report.commits,
      toolsStarted: run.report.tools.started,
      toolsSucceeded: run.report.tools.succeeded,
      toolsFailed: run.report.tools.failed,
      edits: run.report.edits,
      over: run.inputs.length ? run.inputs.filter((input) => input > available).length : undefined,
      evidence: run.report.checks.evidence &&
        run.prompts.slice(1).every((prompt) => JSON.stringify(prompt).includes(run.ticket)),
      success: run.report.success
    }
  },
  Effect.scoped,
  Effect.provide(layer)
)

if (import.meta.main) {
  const ok = await Effect.runPromise(Effect.gen(function*() {
    const results = []
    for (const summaryWindow of [32768, 4096]) {
      for (const cost of [undefined, 1206, 1500]) {
        for (const factor of factors) results.push(yield* reserveTask(factor, summaryWindow, cost))
      }
    }
    yield* Console.table(results)
    return results.every((r) => r.success && r.evidence && r.usedPrefix === (r.logCost !== "unreported"))
  }))
  if (!ok) process.exitCode = 1
}
