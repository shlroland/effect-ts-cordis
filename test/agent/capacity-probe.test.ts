import { expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import { capacityBudget, corpus, runProbe } from "../../examples/long-task/CapacityProbe.ts"

const config = ConfigProvider.layer(ConfigProvider.fromUnknown({
  DEEPSEEK_API_KEY: "test",
  DEEPSEEK_BASE_URL: "https://example.invalid"
}))

test("the probe takes intact generated samples through one real summary commit per kind", async () => {
  const requests: Array<string> = []
  const guard = capacityBudget(Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = await new Request(String(url), init).text()
    requests.push(body)
    const summary = body.includes("Summarize historical data")
    const text = summary ? "Summary preserved" : "OK"
    return Response.json({
      id: "response",
      object: "response",
      model: "deepseek-flash",
      created_at: 1,
      status: "completed",
      output: [{
        type: "message",
        id: "msg",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }]
      }],
      usage: {
        input_tokens: 3800,
        output_tokens: 4,
        total_tokens: 3804,
        input_tokens_details: { cached_tokens: 1000 },
        output_tokens_details: { reasoning_tokens: 0 }
      }
    })
  }, { preconnect: fetch.preconnect }))
  const report = await Effect.runPromise(runProbe(guard).pipe(Effect.provide(config)))
  expect(report.complete).toBe(true)
  expect(report.counts).toEqual({ main: 8, summary: 4 })
  expect(report.samples).toHaveLength(12)
  for (const [index, sample] of report.samples.entries()) {
    expect(sample.phase).toBe((["first", "summary", "after-summary"] as const)[index % 3]!)
    expect(sample).toMatchObject({ input: 3800, missed: true, withoutWarning: true, reserveAtRisk: true })
    const request = requests[index]!
    expect(request.includes("Summary preserved")).toBe(sample.phase === "after-summary")
    expect(request.includes("<history-summary>")).toBe(sample.phase === "after-summary")
    if (sample.kind === "json") expect(JSON.parse(corpus(sample.kind, sample.phase)).length).toBeGreaterThan(10)
    const [low, high] = sample.phase === "first"
      ? [2900, 3041]
      : sample.phase === "summary"
      ? [3200, 3379]
      : [1950, 2534]
    expect(sample.estimate).toBeGreaterThanOrEqual(low!)
    expect(sample.estimate).toBeLessThanOrEqual(high!)
  }
  for (const kind of ["main", "summary"] as const) {
    await expect(guard.transport(kind)("https://example.invalid")).rejects.toThrow("budget exhausted")
  }
  expect(requests).toHaveLength(12)
})

test("failed probes retain HTTP counts without inventing usage or retrying the same sample", async () => {
  const guard = capacityBudget(
    Object.assign(async () => new Response(null, { status: 400 }), { preconnect: fetch.preconnect })
  )
  const report = await Effect.runPromise(runProbe(guard).pipe(Effect.provide(config)))
  expect(report.complete).toBe(false)
  expect(report.failed).toEqual(["chinese", "typescript", "json", "log"])
  expect(report.counts).toEqual({ main: 4, summary: 0 })
  expect(report.samples).toHaveLength(0)
})
