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

// Reclassify the same requests at a different window without simulating a changed conversation.
export const replayCapacity = Effect.fnUntraced(function*(
  csv: string,
  main: RequestBudget,
  summary: RequestBudget
) {
  const trace = readTrace(csv)
  if (trace.unit !== "tokens" || trace.missing || trace.local) {
    return yield* new CapacityError({ message: "Expected a complete token trace with reported inputs" })
  }
  const chat = yield* inputLimits(main)
  const summaries = yield* inputLimits(summary)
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
    const limits = phase === "summary" ? summaries : chat
    return {
      request: row.request,
      phase,
      estimate: row.estimate,
      input: row.input,
      ...compareCapacity(limits, phase, row.estimate, row.input)
    }
  })
})

if (import.meta.main) {
  const csv = await Bun.file(new URL("../../docs/long-task-deepseek-flash-c5-recheck.csv", import.meta.url)).text()
  await Effect.runPromise(Effect.gen(function*() {
    for (const contextWindow of [16384, 8192]) {
      const rows = yield* replayCapacity(csv, { contextWindow, outputReserve: contextWindow / 8 }, {
        contextWindow: 32768,
        outputReserve: 1024
      })
      yield* Console.log({ contextWindow, requests: rows.length, misses: rows.filter((row) => row.missed).length })
      yield* Console.table(rows.filter((row) => row.missed || row.premature))
    }
  }))
}
