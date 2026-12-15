import { App } from "@etsc/core"
import { TokenMeter, TokenMeterError, type TokenMeterOptions, tokenMeterPlugin } from "@etsc/token-meter"
import { expect, test } from "bun:test"
import { Effect, type Schema } from "effect"
import { Prompt } from "effect/ai"

const launch = Effect.fnUntraced(function*(options?: TokenMeterOptions) {
  const app = yield* App.launch(tokenMeterPlugin(options))
  return yield* app.registry.get(TokenMeter)
})

const request = { provider: "test", model: "local", prompt: "hi" }

test("standalone meter counts UTF-8 and normalizes equivalent prompts without reporting provider usage", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const meter = yield* launch()
    expect(yield* meter.estimate("")).toBe(0)
    expect(yield* meter.estimate("a中文🌱")).toBe(11)
    const base = yield* meter.measure(request)
    expect(base.total).toBeGreaterThan(2)
    expect(base).toEqual({ measured: 0, estimated: base.total, total: base.total, source: "estimated" })
    expect(yield* meter.measure({ ...request, prompt: Prompt.make("hi"), tools: [] })).toEqual(base)
    const extended = yield* meter.measure({ ...request, prompt: "hi中文🌱" })
    expect(extended.total - base.total).toBe(10)
    const tools = [{ name: "lookup", description: "查找", inputSchema: { type: "string" } }]
    const withTool = yield* meter.measure({ ...request, tools })
    expect(withTool.total - base.total).toBe(Buffer.byteLength(JSON.stringify(tools[0])))
    const withSystem = yield* meter.measure({ ...request, prompt: Prompt.prependSystem(Prompt.make("hi"), "Rules") })
    expect(withSystem.total).toBeGreaterThan(base.total)
  })))
})

test("each plugin uses its own estimator for both text and whole requests and rounds up", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const first = yield* launch({ estimate: (text) => text.includes("hi") ? 3.1 : 0 })
    const second = yield* launch()
    expect(yield* first.estimate("hi")).toBe(4)
    expect(yield* second.estimate("hi")).toBe(2)
    expect(yield* first.measure(request)).toEqual({ source: "estimated", measured: 0, estimated: 4, total: 4 })
    expect((yield* second.measure(request)).total).toBeGreaterThan(4)
  })))
})

test("invalid estimates, estimator exceptions and unserializable requests fail in the typed channel", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const meter = yield* launch({
      estimate: (text) => {
        if (text.includes("hi")) throw new Error("estimator unavailable")
        return Number(text)
      }
    })
    for (const text of ["-1", "NaN", "Infinity", String(Number.MAX_SAFE_INTEGER + 1)]) {
      expect(yield* Effect.flip(meter.estimate(text))).toBeInstanceOf(TokenMeterError)
    }
    expect(yield* Effect.flip(meter.measure(request))).toBeInstanceOf(TokenMeterError)
    const standard = yield* launch()
    const cyclic: Record<string, Schema.Json> = {}
    cyclic.self = cyclic
    const tools = [{ name: "lookup", description: "Lookup", inputSchema: cyclic }]
    expect(yield* Effect.flip(standard.measure({ ...request, tools }))).toBeInstanceOf(TokenMeterError)
  })))
})
