import { expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import { budget, runLive } from "../../examples/long-task/Live.ts"

test("the live task enforces cumulative HTTP limits across transports, including failed requests", async () => {
  let sends = 0
  const send = Object.assign(async () => {
    sends++
    return new Response(null, { status: 400 })
  }, { preconnect: fetch.preconnect })
  const guard = budget(send)
  for (const [kind, limit] of [["main", 30], ["summary", 8]] as const) {
    for (let i = 0; i < limit; i++) await guard.transport(kind)("https://example.invalid")
    await expect(guard.transport(kind)("https://example.invalid")).rejects.toThrow("budget exhausted")
  }
  expect(sends).toBe(38)
  expect(guard.counts).toEqual({ main: 30, summary: 8 })
})

test("the registered DeepSeek provider goes through the limiter and a failed call has no Usage", async () => {
  let body: unknown
  const guard = budget(Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    body = await new Request(String(url), init).json()
    return new Response(null, { status: 400 })
  }, { preconnect: fetch.preconnect }))
  const result = await Effect.runPromise(
    runLive(guard).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
      DEEPSEEK_API_KEY: "test",
      DEEPSEEK_BASE_URL: "https://example.invalid"
    }))))
  )
  expect(body).toMatchObject({
    tools: [
      { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "edit", parameters: { type: "object", required: ["oldText", "newText"] } },
      { name: "check", parameters: { type: "object" } }
    ]
  })
  expect(result.success).toBe(false)
  expect(result.counts).toEqual({ main: 1, summary: 0 })
  expect(result.samples).toHaveLength(1)
  expect(result.samples[0]).not.toHaveProperty("input")
})

test("Responses counts rejected arguments, corrected calls and repeated writes separately", async () => {
  const calls = [
    { name: "read", params: {} },
    { name: "read", params: { path: 42 } },
    { name: "read", params: { path: "config.ts" } },
    { name: "check", params: {} },
    { name: "edit", params: { oldText: "= 2", newText: "= 4" } },
    { name: "edit", params: { oldText: "= 4", newText: "= 6" } }
  ]
  let step = 0
  const guard = budget(Object.assign(async () => {
    const call = calls[step++]
    const response = { id: `resp_${step}`, model: "deepseek-flash", created_at: 1 }
    const event = (type: string, payload: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
    const frames = [event("response.created", { response })]
    if (call) {
      const item = { id: `fc_${step}`, type: "function_call", call_id: "reused", name: call.name, arguments: "" }
      const args = { item_id: item.id, output_index: 0 }
      const json = JSON.stringify(call.params)
      frames.push(
        event("response.output_item.added", { output_index: 0, item }),
        event("response.function_call_arguments.delta", { ...args, delta: json }),
        event("response.function_call_arguments.done", { ...args, arguments: json }),
        event("response.output_item.done", { output_index: 0, item: { ...item, arguments: json } })
      )
    } else {
      frames.push(
        event("response.output_text.delta", { item_id: "msg", output_index: 0, content_index: 0, delta: "Done" })
      )
    }
    const usage = {
      input_tokens: 120,
      input_tokens_details: { cached_tokens: step === 1 ? 64 : 0 },
      output_tokens: 10,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 130
    }
    frames.push(event("response.completed", { response: { ...response, usage } }))
    return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } })
  }, { preconnect: fetch.preconnect }))
  const result = await Effect.runPromise(
    runLive(guard).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
      DEEPSEEK_API_KEY: "test",
      DEEPSEEK_BASE_URL: "https://example.invalid"
    }))))
  )
  expect(result.tools).toEqual({
    requested: 6,
    queued: 6,
    invalid: 2,
    unknown: 0,
    started: 4,
    succeeded: 3,
    failed: 3,
    edits: 2,
    duplicateEdits: 1,
    longestFailureRun: 2
  })
  expect(result.actions).toEqual(["config.ts", "failed", "edit", "edit"])
  expect(result.samples.map((sample) => sample.requested)).toEqual([1, 1, 1, 1, 1, 1, 0])
  expect(result.samples[0]).toMatchObject({ measured: 0, input: 120, cacheRead: 64 })
  expect(result.samples[1]).toMatchObject({ measured: 120, input: 120, source: "hybrid" })
  expect(result.samples[1]).not.toHaveProperty("cacheRead")
  expect(result.checks.once).toBe(false)
})
