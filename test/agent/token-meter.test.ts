import {
  HistorySegmentId,
  type LlmRequest,
  Model,
  Provider,
  requestPrefix,
  type SessionEvent,
  toPrompt
} from "@etsc/agent-runtime"
import { App } from "@etsc/core"
import { TokenMeter, TokenMeterError, type TokenMeterOptions, tokenMeterPlugin } from "@etsc/token-meter"
import { expect, test } from "bun:test"
import { Effect, type Schema } from "effect"
import { Prompt } from "effect/ai"
import { randomUUID } from "node:crypto"

const launch = Effect.fnUntraced(function*(options?: TokenMeterOptions) {
  const app = yield* App.launch(tokenMeterPlugin(options))
  return yield* app.registry.get(TokenMeter)
})

const request = { model: Model.make({ providerId: "test", id: "local" }), prompt: "hi" }

test("model references preserve usage digests recorded before the model ref migration", async () => {
  const high = { ...request, model: { ...request.model, reasoningEffort: "high" } }
  expect(await Effect.runPromise(requestPrefix(request))).toEqual({
    messageCount: 1,
    digest: "5e139a75a8bc74262bfa20ddaa359bfd47566ca1bf8698527117bd405c83a270"
  })
  expect(await Effect.runPromise(requestPrefix(high))).toEqual({
    messageCount: 1,
    digest: "f2a3cf02618267eda21dcd75217cd24ca142e564e1197852e7b8f2dbc6524771"
  })
})

test("standalone meter counts UTF-8 and normalizes equivalent prompts without reporting provider usage", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const meter = yield* launch()
    expect(meter.unit).toBe("tokens")
    expect(yield* meter.estimate("")).toBe(0)
    expect(yield* meter.estimate("a中文🌱")).toBe(3)
    expect(yield* meter.estimate("🌱")).toBe(1)
    expect(yield* meter.estimate("12345")).toBe(2)
    const base = yield* meter.measure(request)
    expect(base.total).toBeGreaterThan(2)
    expect(base).toEqual({ measured: 0, estimated: base.total, total: base.total, source: "estimated" })
    expect(yield* meter.measure({ ...request, prompt: Prompt.make("hi"), tools: [] })).toEqual(base)
    const extended = yield* meter.measure({ ...request, prompt: "hi中文🌱" })
    expect(extended.total).toBe(Math.ceil(Buffer.byteLength("\nuser: hi中文🌱") / 4))
    const tools = [{ name: "lookup", description: "查找", inputSchema: { type: "string" } }]
    const withTool = yield* meter.measure({ ...request, tools })
    expect(withTool.total).toBe(Math.ceil(Buffer.byteLength(JSON.stringify(tools[0]) + "\n\nuser: hi") / 4))
    const withSystem = yield* meter.measure({ ...request, prompt: Prompt.prependSystem(Prompt.make("hi"), "Rules") })
    expect(withSystem.total).toBeGreaterThan(base.total)
  })))
})

test("each plugin uses its own estimator for both text and whole requests and rounds up", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const first = yield* launch({ estimate: (text) => text.includes("hi") ? 3.1 : 0 })
    const second = yield* launch()
    expect(first.unit).toBe("tokens")
    expect(second.unit).toBe("tokens")
    expect((yield* launch({ unit: "bytes", estimate: (text) => Buffer.byteLength(text) })).unit).toBe("bytes")
    expect(yield* first.estimate("hi")).toBe(4)
    expect(yield* second.estimate("hi")).toBe(1)
    expect(yield* first.measure(request)).toEqual({ source: "estimated", measured: 0, estimated: 4, total: 4 })
    expect((yield* second.measure(request)).total).toBe(3)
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

const segmentId = HistorySegmentId.make(randomUUID())
const baselineFor = Effect.fnUntraced(function*(input: LlmRequest) {
  const prefix = yield* requestPrefix(input)
  if (!prefix) throw new Error("Missing request prefix")
  return {
    segmentId,
    usage: {
      ...prefix,
      segmentId,
      inputTokens: { total: 12000, cacheRead: 3000 },
      outputTokens: { total: 900, reasoning: 500 }
    }
  }
})

const user = { kind: "user", text: "Original question" } as const
const tool = { name: "lookup", description: "Lookup data", inputSchema: { type: "object" } }
const withHistory = (history: ReadonlyArray<SessionEvent>) => ({
  ...request,
  tools: [tool],
  prompt: Prompt.prependSystem(toPrompt(history), "Rules")
})

test("hybrid measurement counts visible calls, results and steering once in model order", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const original = withHistory([user])
    const baseline = yield* baselineFor(original)
    const inputs: Array<string> = []
    const meter = yield* launch({
      estimate: (text) => {
        inputs.push(text)
        return 2400
      }
    })
    expect(yield* meter.measure(withHistory([user]), baseline)).toEqual({
      source: "hybrid",
      measured: 12000,
      estimated: 0,
      total: 12000
    })
    expect(inputs).toEqual([])
    const calls = ["a", "b"].map((id) => ({ name: "lookup", id, input: { id } }))
    const assistant: SessionEvent = {
      kind: "assistant",
      text: "Looking",
      calls,
      content: [{ type: "reasoning", text: "private reasoning" }]
    }
    const results = calls.map(({ name, id }): SessionEvent => ({
      kind: "tool-result",
      name,
      id,
      result: { kind: "success", value: "result-" + id }
    }))
    const next = (events: ReadonlyArray<SessionEvent>) =>
      withHistory([user, assistant, ...events, { kind: "user", text: "steering" }])
    for (const events of [results, results.toReversed()]) {
      expect(yield* meter.measure(next(events), baseline)).toEqual({
        source: "hybrid",
        measured: 12000,
        estimated: 2400,
        total: 14400
      })
    }
    expect(inputs[1]).toEqual(inputs[0])
    for (const text of ["Looking", "result-a", "result-b", "steering"]) expect(inputs[0]).toContain(text)
    for (const text of [user.text, tool.description, "Rules", "private reasoning"]) {
      expect(inputs[0]).not.toContain(text)
    }
    const bytes = yield* launch({ estimate: (text) => Buffer.byteLength(text), unit: "bytes" })
    const full = yield* bytes.measure(next(results))
    expect(yield* bytes.measure(next(results), baseline)).toEqual(full)
    const breakdown = yield* bytes.breakdown(next(results), baseline)
    expect(breakdown.measurement).toEqual(full)
    expect(breakdown.items.every(({ coverage }) => coverage === "estimated")).toBe(true)
  })))
})

test("changes to request configuration, covered messages or segment invalidate measured input", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const meter = yield* launch()
    const original = withHistory([user])
    const baseline = yield* baselineFor(original)
    for (
      const changed of [
        { ...original, model: { ...original.model, providerId: Provider.Id.make("other") } },
        { ...original, model: { ...original.model, id: Model.Id.make("other") } },
        { ...original, model: { ...original.model, reasoningEffort: "high" } },
        { ...original, tools: [{ ...tool, inputSchema: { type: "string" } }] },
        { ...original, prompt: Prompt.prependSystem(toPrompt([user]), "New rules") },
        {
          ...original,
          prompt: Prompt.fromMessages([...original.prompt.content, Prompt.systemMessage({ content: "Late" })])
        },
        withHistory([]),
        withHistory([user, { kind: "user", text: "merged" }]),
        withHistory([{ kind: "user", text: "<history-summary>replacement</history-summary>" }])
      ]
    ) {
      expect(yield* meter.measure(changed, baseline)).toEqual(yield* meter.measure(changed))
    }
    const full = yield* meter.measure(original)
    expect(yield* meter.measure(original, { ...baseline, segmentId: HistorySegmentId.make(randomUUID()) })).toEqual(
      full
    )
    for (const inputTokens of [{}, { total: 0 }, { total: -1 }, { total: 1.5 }, { total: 2 ** 53 }]) {
      expect(yield* meter.measure(original, { segmentId, usage: { ...baseline.usage, inputTokens } })).toEqual(full)
    }
    const huge = yield* launch({ estimate: () => Number.MAX_SAFE_INTEGER })
    const next = withHistory([user, { kind: "assistant", text: "Answer" }])
    expect(yield* Effect.flip(huge.measure(next, baseline))).toBeInstanceOf(TokenMeterError)
  })))
})

test("breakdown reconciles visible parts and overhead without retaining payloads", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const meter = yield* launch()
    const calls = ["same", "second"].map((id) => ({ id, name: "lookup", input: { key: "secret-param" } }))
    const original = withHistory([user])
    const baseline = yield* baselineFor(original)
    const input = withHistory([
      user,
      { kind: "assistant", text: "中文🌱", calls, content: [{ type: "reasoning", text: "hidden" }] },
      { kind: "tool-result", id: "second", name: "lookup", result: { kind: "failure", message: "secret-error" } },
      { kind: "tool-result", id: "same", name: "lookup", result: { kind: "success", value: "secret-result" } },
      { kind: "assistant", text: "", calls: [calls[0]!] },
      { kind: "tool-result", id: "same", name: "lookup", result: { kind: "success", value: 42 } }
    ])
    const report = yield* meter.breakdown(input, baseline)
    expect(report.measurement).toEqual(yield* meter.measure(input, baseline))
    expect(report.measurement.measured).toBe(12000)
    expect(report.fullEstimate).toBe((yield* meter.measure(input)).total)
    expect(report.difference).toBe(report.fullEstimate - report.items.reduce((n, item) => n + item.estimated, 0))
    const added = report.items.filter((item) => item.coverage === "added")
    const rounding = added.reduce((n, item) => n + item.estimated, 0) - report.measurement.estimated
    expect(rounding).toBeGreaterThanOrEqual(0)
    expect(rounding).toBeLessThan(added.length)
    expect(report.items.filter((item) => item.kind === "tool-result")).toMatchObject([
      { messageIndex: 3, partIndex: 0, callId: "same", name: "lookup" },
      { messageIndex: 3, partIndex: 1, callId: "second" },
      { messageIndex: 5, partIndex: 0, callId: "same" }
    ])
    expect(report.items.filter((item) => item.kind !== "overhead").map((item) => item.kind)).toEqual([
      "tool-definition",
      "system",
      "user",
      "assistant",
      "tool-call",
      "tool-call",
      "tool-result",
      "tool-result",
      "tool-call",
      "tool-result"
    ])
    for (const text of ["secret-", "hidden", "中文", user.text, tool.description]) {
      expect(JSON.stringify(report)).not.toContain(text)
    }
    const changed = yield* meter.breakdown(
      { ...input, model: { ...input.model, id: Model.Id.make("other") } },
      baseline
    )
    expect(changed.items.every((item) => item.coverage === "estimated")).toBe(true)
  })))
})

test("breakdown handles empty and non-text prompts, rounding and typed estimation failures", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const meter = yield* launch()
    const empty = yield* meter.breakdown({ ...request, prompt: Prompt.empty })
    expect(empty.items).toEqual([])
    expect(empty.fullEstimate).toBe(0)
    const prompt = Prompt.fromMessages([
      Prompt.systemMessage({ content: "rules\n\"测试\"" }),
      Prompt.userMessage({ content: [Prompt.filePart({ mediaType: "image/png", data: "abcd" })] })
    ])
    const report = yield* meter.breakdown({ ...request, prompt, tools: [tool, { ...tool, name: "more" }] })
    expect(report.difference).toBe(report.fullEstimate - report.items.reduce((n, item) => n + item.estimated, 0))
    expect(report.items).toContainEqual(expect.objectContaining({ kind: "other", messageIndex: 1, partIndex: 0 }))
    const custom = yield* launch({ estimate: () => 1.2 })
    const rounded = yield* custom.breakdown(request)
    expect(rounded.difference).toBe(2 - 2 * rounded.items.length)
    const invalid = yield* launch({ estimate: (text) => text.includes("user") && text.includes("hi") ? 5 : NaN })
    expect((yield* invalid.measure(request)).total).toBe(5)
    expect(yield* Effect.flip(invalid.breakdown(request))).toBeInstanceOf(TokenMeterError)
    const overflow = yield* launch({ estimate: () => Number.MAX_SAFE_INTEGER })
    expect(yield* Effect.flip(overflow.breakdown(request))).toBeInstanceOf(TokenMeterError)
  })))
})

test("projection counts visible content once and preserves original messages for prefix checks", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const inputs: Array<string> = []
    const meter = yield* launch({
      estimate: (text) => {
        inputs.push(text)
        return Buffer.byteLength(text) / 4
      }
    })
    const original = withHistory([user])
    const baseline = yield* baselineFor(original)
    const visible = "line 1\n中文 \"quoted\""
    const result = (raw: string) =>
      Prompt.toolResultPart({
        name: "lookup",
        id: "id1",
        result: raw,
        isFailure: false,
        providerExecuted: false,
        modelOutput: [
          Prompt.textPart({ text: visible }),
          Prompt.filePart({
            data: new Uint8Array([1, 2, 3]),
            mediaType: "image/png"
          })
        ]
      })
    const next = (raw: string) => ({
      ...original,
      prompt: Prompt.fromMessages([
        ...original.prompt.content,
        Prompt.assistantMessage({
          content: [
            Prompt.toolCallPart({ name: "lookup", id: "id1", params: { query: "value" }, providerExecuted: false })
          ]
        }),
        Prompt.toolMessage({ content: [result(raw)] })
      ])
    })
    const input = next("private payload")
    const before = JSON.stringify(input)
    const measured = yield* meter.measure(input, baseline)
    expect(inputs).toHaveLength(1)
    const text = inputs[0]!
    expect(text.split(visible)).toHaveLength(2)
    for (const value of ["id1", "lookup", "{\"query\":\"value\"}", "AQID", "image/png"]) expect(text).toContain(value)
    for (const value of ["private payload", "~effect", "options", "providerExecuted", tool.description, user.text]) {
      expect(text).not.toContain(value)
    }
    expect(measured.estimated).toBe(Math.ceil(Buffer.byteLength(text) / 4))
    expect((yield* meter.breakdown(input, baseline)).measurement).toEqual(measured)
    expect(JSON.stringify(input)).toEqual(before)
    const prior = yield* baselineFor(input)
    expect((yield* meter.measure(next("changed payload"), prior)).source).toBe("estimated")
  })))
})

test("raw tool output and JSON data retain user fields without framework wrappers", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const meter = yield* launch()
    const input = (value: Schema.Json) => ({
      ...request,
      prompt: Prompt.fromMessages([
        Prompt.toolMessage({
          content: [Prompt.toolResultPart({
            id: "call",
            name: "read",
            result: value,
            isFailure: false,
            providerExecuted: false
          })]
        })
      ])
    })
    const data = { options: { role: "user" }, text: "hello" }
    for (const value of ["line\n".repeat(40), data]) {
      const payload = typeof value === "string" ? value : JSON.stringify(value)
      const total = Math.ceil(Buffer.byteLength("\ntool: call\n" + payload) / 4)
      expect((yield* meter.measure(input(value))).total).toBe(total)
    }
  })))
})
