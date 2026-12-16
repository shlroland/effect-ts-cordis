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

test("pruning leaves every small-output request byte-for-byte unchanged", async () => {
  const sent: Array<string> = []
  const control: Array<string> = []
  const original = await Effect.runPromise(
    sample(128, true, undefined, (prompt) => control.push(JSON.stringify(prompt)))
  )
  const pruned = await Effect.runPromise(sample(128, true, 384, (prompt) => sent.push(JSON.stringify(prompt))))
  expect(pruned).toEqual(original)
  expect(sent).toEqual(control)
})

test("a long first turn completes with stable previews, exactly one result per call and the latest group intact", async () => {
  const sent: Array<Array<{ id: string; result: unknown }>> = []
  const run = await Effect.runPromise(sample(4096, true, 384, (prompt) => {
    sent.push(prompt.content.flatMap((message) =>
      message.role === "tool"
        ? message.content.flatMap((part) => part.type === "tool-result" ? [{ id: part.id, result: part.result }] : [])
        : []
    ))
  }))
  expect(run).toMatchObject({ requests: 9, executions: 8, summaries: 0, outcome: "Done" })
  expect(run.steps[3]?.previews).toEqual(["call-1"])
  expect(sent).toHaveLength(9)
  const previews = new Map<string, unknown>()
  const original = "a".repeat(4096)
  for (const [step, results] of sent.entries()) {
    expect(results.map(({ id }) => id)).toEqual(Array.from({ length: step }, (_, i) => `call-${i + 1}`))
    if (step) expect(results.at(-1)?.result).toBe(original)
    for (const { id, result } of results) {
      if (previews.has(id)) expect(result).toBe(previews.get(id))
      if (result !== original) {
        expect(result).toContain("omitted")
        previews.set(id, result)
      }
    }
    expect(run.steps[step]?.previews).toEqual([...previews.keys()])
    expect(run.steps[step]!.total).toBeLessThanOrEqual(13516)
  }
  expect(previews.size).toBe(7)
})

test("an oversized latest result remains protected and stops the turn", async () => {
  const run = await Effect.runPromise(sample(16384, false, 384))
  expect(run).toMatchObject({ requests: 1, executions: 1, summaries: 0, outcome: "context-overflow" })
})
