import { expect, test } from "bun:test"
import { Effect } from "effect"
import { catalogTask } from "../../examples/long-task/CatalogTask.ts"

for (const window of [8192, 16384, 32768]) {
  test(`dynamic skill directories preserve the long task under a ${window} token window`, async () => {
    const fixed = await Effect.runPromise(catalogTask(window, "static"))
    const dynamic = await Effect.runPromise(catalogTask(window, "dynamic"))
    expect(fixed.initialNames).toBe(240)
    expect(dynamic.initialNames).toBeGreaterThan(0)
    expect(dynamic.initialNames).toBeLessThan(fixed.initialNames)
    expect(dynamic.firstSentNames).toBe(dynamic.initialNames)
    expect(dynamic.initialCost).toBeLessThanOrEqual(Math.floor(dynamic.available / 50))
    expect(dynamic).toMatchObject({
      success: true,
      evidence: true,
      retainedInputs: true,
      requests: 21,
      toolsStarted: 21,
      toolsSucceeded: 20,
      edits: 1,
      rejected: 0,
      retries: 0,
      rawUnder: 0,
      rawOver: 0
    })
    expect(dynamic.peakSimulated).toBeLessThanOrEqual(dynamic.available)
    if (fixed.initialCost > fixed.available) {
      expect(fixed).toMatchObject({ success: false, requests: 0, summaries: 0, firstSentNames: 0 })
      expect(fixed.outcome).toContain("Context remains over budget")
    } else {
      expect(fixed).toMatchObject({ success: true, evidence: true, retainedInputs: true, requests: 21, edits: 1 })
      expect(dynamic.totalEstimated).toBeLessThan(fixed.totalEstimated)
      expect(dynamic.summaries).toBeLessThan(fixed.summaries)
    }
  }, 15000)
}
