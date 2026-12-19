import { inputLimits } from "@etsc/context-compaction"
import { Console, Effect, Schema } from "effect"
import probe from "../../docs/context-capacity-deepseek-flash.json"
import { CapacityError, capacityTrace, compareCapacity, projectedInput } from "./Capacity.ts"

export const factors = [1, 1.25, 1.5] as const
const phases = ["first", "increment", "summary", "after-summary"] as const
const probeRow = Schema.Struct({
  phase: Schema.Literals(phases),
  estimate: Schema.Int,
  input: Schema.Int
})

export const observations = Effect.fnUntraced(function*(original: string, recheck: string) {
  const first = yield* capacityTrace(original)
  const second = yield* capacityTrace(recheck)
  const standalone = yield* Schema.decodeUnknownEffect(Schema.Array(probeRow))(probe.samples)
  // Both C5 runs begin with the same sequence of measurements. Keep the divergent tails intact.
  let shared = 0
  while (shared < first.length && shared < second.length) {
    const a = first[shared]!
    const b = second[shared]!
    if (a.phase !== b.phase || a.measured !== b.measured || a.estimate !== b.estimate || a.input !== b.input) break
    shared++
  }
  const rows = [...first, ...second.slice(shared), ...standalone.map((s) => ({ ...s, measured: 0 }))]
  if (rows.some((row) => row.phase === "full" || row.estimate < row.measured)) {
    return yield* new CapacityError({ message: "Unexpected phase or negative local input in capacity samples" })
  }
  return { shared, rows }
})

export const sweep = Effect.fnUntraced(function*(original: string, recheck: string) {
  const { rows, shared } = yield* observations(original, recheck)
  const windows = Array.from({ length: 32 }, (_, i) => (i + 1) * 512)
  const budgets = yield* Effect.forEach(
    windows,
    (contextWindow) => inputLimits({ contextWindow, outputReserve: contextWindow / 8 })
  )
  const results = factors.flatMap((factor) =>
    [...phases, "all" as const].map((phase) => {
      let over = 0
      let fits = 0
      let missed = 0
      let withoutWarning = 0
      let premature = 0
      for (const row of rows) {
        if (phase !== "all" && phase !== row.phase) continue
        const size = projectedInput(row.measured, row.estimate - row.measured, factor)
        for (const limits of budgets) {
          const decision = compareCapacity(limits, row.phase, size, row.input)
          if (row.input > limits.available) over++
          else fits++
          if (decision.missed) missed++
          if (decision.withoutWarning) withoutWarning++
          if (decision.premature) premature++
        }
      }
      return { factor, phase, over, fits, missed, withoutWarning, premature }
    })
  )
  return { shared, samples: rows.length, windows: budgets.length, results }
})

export const readC5 = (suffix: "" | "-recheck") =>
  Bun.file(new URL(`../../docs/long-task-deepseek-flash-c5${suffix}.csv`, import.meta.url)).text()

if (import.meta.main) {
  const { results, ...counts } = await Effect.runPromise(sweep(await readC5(""), await readC5("-recheck")))
  await Effect.runPromise(Console.log(counts).pipe(Effect.andThen(Console.table(results))))
}
