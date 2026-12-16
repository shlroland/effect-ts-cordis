import { inputLimits } from "@etsc/context-compaction"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import probe from "../../docs/context-capacity-deepseek-flash.json"
import { compareAllowances, compareCapacity, replayCapacity } from "../../examples/long-task/Capacity.ts"

test("capacity rounds safety up and the compaction target down, including small and custom budgets", async () => {
  expect(await Effect.runPromise(inputLimits({ contextWindow: 16384, outputReserve: 2048 })))
    .toEqual({ available: 13516, margin: 820, threshold: 12164.4, target: 10137 })
  expect(await Effect.runPromise(inputLimits({ contextWindow: 4096, outputReserve: 512 })))
    .toEqual({ available: 3379, margin: 205, threshold: 3041.1, target: 2534 })
  expect(await Effect.runPromise(inputLimits({ contextWindow: 8, outputReserve: 1, safetyMargin: 0 })))
    .toEqual({ available: 7, margin: 0, threshold: 6.3, target: 5 })
  for (const safetyMargin of [-1, 1.2, Infinity, 7, 8]) {
    const result = await Effect.runPromise(
      Effect.flip(inputLimits({ contextWindow: 8, outputReserve: 1, safetyMargin }))
    )
    expect(result._tag).toBe("SessionError")
  }
})

test("capacity separates unflagged input overruns, consumed output reserve and early refusals", async () => {
  const limits = await Effect.runPromise(inputLimits({ contextWindow: 1200, outputReserve: 100, safetyMargin: 100 }))
  expect(compareCapacity(limits, "first", 900, 1000).missed).toBe(false)
  expect(compareCapacity(limits, "first", 900, 1100)).toMatchObject({
    missed: true,
    withoutWarning: true,
    reserveAtRisk: false
  })
  expect(compareCapacity(limits, "after-summary", 901, 1101)).toMatchObject({
    missed: true,
    withoutWarning: false,
    reserveAtRisk: true
  })
  expect(compareCapacity(limits, "summary", 1000, 1001).withoutWarning).toBe(true)
  expect(compareCapacity(limits, "increment", 1001, 1000).premature).toBe(true)
})

test("C5 recheck fits its original budget but misses two post-summary warnings at half the window", async () => {
  const csv = await Bun.file(new URL("../../docs/long-task-deepseek-flash-c5-recheck.csv", import.meta.url)).text()
  const run = (contextWindow: number) =>
    Effect.runPromise(replayCapacity(
      csv,
      { contextWindow, outputReserve: contextWindow / 8 },
      { contextWindow: 32768, outputReserve: 1024 }
    ))
  const original = await run(16384)
  expect(original).toHaveLength(22)
  expect(original.some((row) => row.missed)).toBe(false)
  const smaller = await run(8192)
  expect(smaller.filter((row) => row.missed).map((row) => row.request)).toEqual([8, 14, 19])
  expect(smaller.filter((row) => row.withoutWarning).map((row) => [row.phase, row.request]))
    .toEqual([["after-summary", 14], ["after-summary", 19]])
  expect(smaller.filter((row) => row.reserveAtRisk).map((row) => row.request)).toEqual([14, 19])
  expect(compareAllowances(smaller).find((row) => row.factor === 1.25)).toMatchObject({ missed: 1, premature: 0 })
})

test("allowances scale only new content and admit an exact fit", () => {
  const rows = compareAllowances([{ estimate: 950, measured: 850, input: 1001, available: 1000 }])
  expect(rows.find((row) => row.factor === 1.5)).toMatchObject({ missed: 1, maxUnderestimate: 1 })
  expect(rows.find((row) => row.factor === 1.6)).toMatchObject({ missed: 0, maxUnderestimate: 0 })
})

test("C6 provider inputs reproduce the recorded capacity decisions across all three phases", async () => {
  const limits = await Effect.runPromise(inputLimits(probe.windowBudget))
  expect(probe.complete).toBe(true)
  expect(probe.counts).toEqual({ main: 8, summary: 4 })
  expect(probe.statuses).toEqual(Array(12).fill(200))
  for (const phase of ["first", "summary", "after-summary"] as const) {
    const samples = probe.samples.filter((s) => s.phase === phase)
    expect(samples.map((s) => s.kind)).toEqual(["chinese", "typescript", "json", "log"])
    for (const sample of samples) {
      expect(sample).toMatchObject(compareCapacity(limits, phase, sample.estimate, sample.input))
    }
    expect(samples.filter((s) => s.withoutWarning)).toHaveLength(phase === "first" ? 3 : phase === "summary" ? 4 : 0)
  }
  expect(probe.samples.filter((s) => s.input > probe.windowBudget.contextWindow)).toHaveLength(6)
  expect(probe.samples.filter((s) => s.reserveAtRisk)).toHaveLength(6)
})

test("a multiplier that covers the original C6 misses can fail at a nearby window", async () => {
  const replay = async (contextWindow: number) => {
    const { available } = await Effect.runPromise(inputLimits({ contextWindow, outputReserve: contextWindow / 8 }))
    return compareAllowances(probe.samples.map((s) => ({ ...s, available })))
  }
  const smaller = await replay(3584)
  expect(smaller[0]).toMatchObject({ factor: 1, missed: 2, premature: 0 })
  const original = await replay(4096)
  expect(original[0]).toEqual({ factor: 1, missed: 7, premature: 0, maxUnderestimate: 1694 })
  expect(original[1]).toMatchObject({ factor: 1.25, missed: 0, premature: 1 })
  const larger = await replay(5120)
  expect(larger[1]).toMatchObject({ factor: 1.25, missed: 4, premature: 0 })
  expect(larger[2]).toMatchObject({ factor: 1.5, missed: 0, premature: 4 })
})
