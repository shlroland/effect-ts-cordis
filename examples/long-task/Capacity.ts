import { inputLimits, type RequestBudget } from "@etsc/context-compaction"
import { Console, Effect, Schema } from "effect"
import { readTrace } from "./Analyze.ts"

export class CapacityError extends Schema.TaggedError<CapacityError>()("CapacityError", {
  message: Schema.String
}) {}

export type Phase = "first" | "after-summary" | "summary" | "increment" | "full"

export function compareCapacity(
  limits: Effect.Success<ReturnType<typeof inputLimits>>,
  phase: Phase,
  estimate: number,
  input: number
) {
  const { available, margin, threshold } = limits
  const missed = estimate <= available && input > available
  return {
    error: estimate - input,
    missed,
    withoutWarning: missed && (phase === "summary" || estimate <= threshold),
    reserveAtRisk: missed && input > available + margin,
    premature: estimate > available && input <= available
  }
}

export const capacityTrace = Effect.fnUntraced(function*(csv: string) {
  const trace = readTrace(csv)
  if (trace.unit !== "tokens" || trace.missing || trace.local) {
    return yield* new CapacityError({ message: "Expected a complete token trace with reported inputs" })
  }
  return trace.samples.map((row, index) => {
    const phase: Phase = row.kind === "summary" ?
      "summary"
      : index === 0 ?
      "first"
      : row.source === "hybrid" ?
      "increment"
      : trace.samples[index - 1]?.kind === "summary"
      ? "after-summary"
      : "full"
    return {
      request: row.request,
      phase,
      measured: row.prefix ?? 0,
      estimate: row.estimate,
      input: row.input
    }
  })
})

// Reclassify the same requests at a different window without simulating a changed conversation.
export const replayCapacity = Effect.fnUntraced(function*(csv: string, main: RequestBudget, summary: RequestBudget) {
  const rows = yield* capacityTrace(csv)
  const chat = yield* inputLimits(main)
  const summaries = yield* inputLimits(summary)
  return rows.map((row) => {
    const limits = row.phase === "summary" ? summaries : chat
    return { ...row, available: limits.available, ...compareCapacity(limits, row.phase, row.estimate, row.input) }
  })
})

interface Observation {
  readonly estimate: number
  readonly input: number
  readonly available: number
  readonly measured?: number
}

// Only the locally estimated portion is uncertain. Keep provider-reported prefixes intact.
export function projectedInput(measured: number, estimated: number, factor: number) {
  return measured + Math.ceil(estimated * factor)
}

export function compareAllowances(rows: ReadonlyArray<Observation>) {
  return [1, 1.25, 1.5, 1.6, 2].map((factor) => {
    let missed = 0
    let premature = 0
    let maxUnderestimate = 0
    for (const { available, estimate, input, measured = 0 } of rows) {
      const projected = projectedInput(measured, estimate - measured, factor)
      if (projected <= available && input > available) missed++
      if (projected > available && input <= available) premature++
      maxUnderestimate = Math.max(maxUnderestimate, input - projected)
    }
    return { factor, missed, premature, maxUnderestimate }
  })
}

if (import.meta.main) {
  const csv = await Bun.file(new URL("../../docs/long-task-deepseek-flash-c5-recheck.csv", import.meta.url)).text()
  const { default: probe } = await import("../../docs/context-capacity-deepseek-flash.json")
  await Effect.runPromise(Effect.gen(function*() {
    for (const contextWindow of [16384, 8192]) {
      const rows = yield* replayCapacity(
        csv,
        { contextWindow, outputReserve: contextWindow / 8 },
        { contextWindow: 32768, outputReserve: 1024 }
      )
      yield* Console.log({ dataset: "C5", contextWindow, requests: rows.length })
      const mismatches = rows.filter((row) => row.missed || row.premature)
      if (mismatches.length) yield* Console.table(mismatches)
      yield* Console.table(compareAllowances(rows))
    }
    for (const contextWindow of [3584, probe.windowBudget.contextWindow, 5120, 6144]) {
      const { available } = yield* inputLimits({ contextWindow, outputReserve: contextWindow / 8 })
      yield* Console.log({ dataset: "C6", contextWindow, available, requests: probe.samples.length })
      yield* Console.table(compareAllowances(probe.samples.map((sample) => ({ ...sample, available }))))
    }
  }))
}
