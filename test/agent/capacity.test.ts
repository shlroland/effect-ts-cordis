import { inputLimits } from "@etsc/context-compaction"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { compareCapacity, replayCapacity } from "../../examples/long-task/Capacity.ts"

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
})
