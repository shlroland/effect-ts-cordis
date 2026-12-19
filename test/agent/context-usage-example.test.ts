import { expect, test } from "bun:test"
import { Effect } from "effect"
import { sample } from "../../examples/context-usage/Run.ts"

for (
  const scenario of [
    { bytes: 128, requests: 9, executions: 8, summaries: 0, outcome: "Done" },
    { bytes: 18432, requests: 3, executions: 3, summaries: 0, outcome: "context-overflow" }
  ]
) {
  test(`inspecting ${scenario.bytes} B results preserves first-turn decisions`, async () => {
    const { steps, ...run } = await Effect.runPromise(sample(scenario.bytes))
    expect(run).toEqual({ ...scenario, commits: 0 })
    expect(await Effect.runPromise(sample(scenario.bytes, { inspect: false }))).toEqual({ ...run, steps: [] })
    expect(steps).toHaveLength(scenario.executions + 1)
    expect(steps[0]?.results).toBe(0)
    const last = steps.at(-1)!
    expect(last.largest).toMatchObject({ kind: "tool-result", name: "sample", callId: "call-1" })
    expect(last.results).toBeGreaterThan(scenario.bytes * scenario.executions / 4)
    expect(last.total > 13516).toBe(scenario.outcome === "context-overflow")
  })
}

test("pruning leaves every small-output request byte-for-byte unchanged", async () => {
  const sent: Array<string> = []
  const control: Array<string> = []
  const original = await Effect.runPromise(
    sample(128, { onSend: (prompt) => control.push(JSON.stringify(prompt)) })
  )
  const pruned = await Effect.runPromise(
    sample(128, { toolResultPreviewBytes: 384, intraTurn: true, onSend: (prompt) => sent.push(JSON.stringify(prompt)) })
  )
  expect(pruned).toEqual(original)
  expect(sent).toEqual(control)
})

test("a long first turn completes with stable previews, exactly one result per call and the latest group intact", async () => {
  const sent: Array<Array<{ id: string; result: unknown }>> = []
  const run = await Effect.runPromise(sample(18432, {
    toolResultPreviewBytes: 384,
    onSend: (prompt) => {
      sent.push(prompt.content.flatMap((message) =>
        message.role === "tool"
          ? message.content.flatMap((part) => part.type === "tool-result" ? [{ id: part.id, result: part.result }] : [])
          : []
      ))
    }
  }))
  expect(run).toMatchObject({ requests: 9, executions: 8, summaries: 0, outcome: "Done" })
  expect(run.steps[3]?.previews).toEqual(["call-1"])
  expect(sent).toHaveLength(9)
  const previews = new Map<string, unknown>()
  const original = "a".repeat(18432)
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
  expect(previews.size).toBeGreaterThan(0)
})

test("an oversized latest result remains protected and stops the turn", async () => {
  const run = await Effect.runPromise(sample(65536, { inspect: false, toolResultPreviewBytes: 384, intraTurn: true }))
  expect(run).toMatchObject({ requests: 1, executions: 1, summaries: 0, outcome: "context-overflow" })
})

test("a 24-call turn needs intra-turn compaction and preserves a contiguous suffix of complete groups", async () => {
  const options = { count: 24, toolResultPreviewBytes: 2048 }
  const baseline = await Effect.runPromise(sample(18432, options))
  expect(baseline).toMatchObject({
    requests: baseline.executions,
    summaries: 0,
    commits: 0,
    outcome: "context-overflow"
  })
  expect(baseline.executions).toBeGreaterThan(3)
  expect(baseline.executions).toBeLessThan(24)
  const sent: Array<string> = []
  const run = await Effect.runPromise(sample(18432, {
    ...options,
    intraTurn: true,
    onSend: (prompt) => {
      const step = sent.length
      const text = JSON.stringify(prompt)
      sent.push(text)
      expect(text.split("Sample 24 times")).toHaveLength(2)
      const calls = prompt.content.flatMap((message) =>
        message.role === "assistant"
          ? message.content.flatMap((part) => part.type === "tool-call" ? [part.id] : [])
          : []
      )
      const results = prompt.content.flatMap((message) =>
        message.role === "tool"
          ? message.content.flatMap((part) => part.type === "tool-result" ? [part] : [])
          : []
      )
      expect(calls).toEqual(results.map((part) => part.id))
      expect(calls).toEqual(Array.from({ length: calls.length }, (_, i) => `call-${step - calls.length + i + 1}`))
      if (step > 0) expect(results.at(-1)?.result).toBe("a".repeat(18432))
      expect(text.split("<history-summary>")).toHaveLength(calls.length < step ? 2 : 1)
    }
  }))
  expect(run).toMatchObject({ requests: 25, executions: 24, outcome: "Done" })
  expect(run.commits).toBeGreaterThan(1)
  expect(run.steps.every((step) => step.previews.length === 0)).toBe(true)
  expect(run.steps).toHaveLength(25)
  expect(run.steps.every((step) => step.total <= 13516)).toBe(true)
  expect(run.summaries).toBeGreaterThan(run.commits)
  const wide: Array<string> = []
  const larger = await Effect.runPromise(sample(18432, {
    ...options,
    intraTurn: true,
    summaryWindow: 32768,
    onSend: (prompt) => wide.push(JSON.stringify(prompt))
  }))
  expect(larger).toEqual({ ...run, summaries: run.commits })
  expect(wide).toEqual(sent)
})
