import { expect, test } from "bun:test"
import { Effect } from "effect"
import { sample } from "../../examples/context-usage/Run.ts"

for (
  const scenario of [
    { bytes: 128, requests: 9, executions: 8, summaries: 0, outcome: "Done" },
    { bytes: 4096, requests: 3, executions: 3, summaries: 0, outcome: "context-overflow" }
  ]
) {
  test(`inspecting ${scenario.bytes} B results preserves first-turn decisions`, async () => {
    const { steps, ...run } = await Effect.runPromise(sample(scenario.bytes))
    expect(run).toEqual(scenario)
    expect(await Effect.runPromise(sample(scenario.bytes, false))).toEqual({ ...run, steps: [] })
    expect(steps).toHaveLength(scenario.executions + 1)
    expect(steps[0]?.results).toBe(0)
    const last = steps.at(-1)!
    expect(last.largest).toMatchObject({ kind: "tool-result", name: "sample", callId: "call-1" })
    expect(last.results).toBeGreaterThan(scenario.bytes * scenario.executions)
    expect(last.total > 13516).toBe(scenario.outcome === "context-overflow")
  })
}
