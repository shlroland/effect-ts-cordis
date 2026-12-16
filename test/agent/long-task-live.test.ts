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
