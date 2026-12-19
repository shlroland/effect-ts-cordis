import {
  type CreateAgentOptions,
  type Llm,
  type LlmProvider,
  type LlmRequest,
  Model,
  Provider,
  type RunTurnOptions
} from "@etsc/agent-runtime"
import { expect, expectTypeOf, test } from "bun:test"
import { Schema } from "effect"

test("model references keep provider and model IDs distinct", () => {
  const providerId = Provider.Id.make("company")
  const id = Model.Id.make("internal-model")
  const ref = Model.Ref.make({ providerId, id })

  expectTypeOf(ref.providerId).toEqualTypeOf<Provider.Id>()
  expectTypeOf(ref.id).toEqualTypeOf<Model.Id>()
  expectTypeOf(id).not.toExtend<Provider.Id>()
  expectTypeOf(providerId).not.toExtend<Model.Id>()
  expectTypeOf<string>().not.toExtend<Provider.Id>()
  expectTypeOf<string>().not.toExtend<Model.Id>()
  expectTypeOf<Parameters<typeof Llm.Service.registerProvider>[0]>().toEqualTypeOf<Provider.Id>()
  expectTypeOf<Parameters<LlmProvider>[0]>().toEqualTypeOf<Model.Id>()
  expectTypeOf<CreateAgentOptions["model"]>().toEqualTypeOf<Model.Ref>()
  expectTypeOf<RunTurnOptions["model"]>().toEqualTypeOf<Model.Ref>()
  expectTypeOf<LlmRequest["model"]>().toEqualTypeOf<Model.Ref>()
  expect(ref).toStrictEqual({ providerId, id })
})

test("a model reference round-trips plain strings and the provider's reasoning effort", () => {
  const input = { providerId: "company", id: "org/internal-model", reasoningEffort: "custom" }
  const ref = Model.make(input)
  expectTypeOf(ref).toEqualTypeOf<Model.Ref>()
  expect(Schema.encodeSync(Model.Ref)(ref)).toStrictEqual(input)
  expect(Schema.decodeUnknownSync(Model.Ref)(JSON.parse(JSON.stringify(ref)))).toStrictEqual(ref)
})

test("decoding a model reference requires both IDs and a string effort when supplied", () => {
  const decode = Schema.decodeUnknownOption(Model.Ref)
  expect(decode({ id: "internal-model" })._tag).toBe("None")
  expect(decode({ providerId: "company" })._tag).toBe("None")
  expect(decode({ providerId: "company", id: 1 })._tag).toBe("None")
  expect(decode({ providerId: "company", id: "internal-model", reasoningEffort: null })._tag).toBe("None")
})

test("a provider catalog preserves model order, branded IDs and independent token limits", () => {
  const input = [
    {
      id: "org/chat",
      name: "Company Chat",
      contextWindow: 32768,
      maxInputTokens: 32768,
      maxOutputTokens: 4096,
      reasoningEfforts: ["off", "custom"]
    },
    { id: "brief", maxOutputTokens: 1 }
  ]
  const catalog = Schema.decodeUnknownSync(Model.Catalog)(input)
  expectTypeOf(catalog).toEqualTypeOf<ReadonlyArray<Model.Info>>()
  expectTypeOf<Model.Info["id"]>().toEqualTypeOf<Model.Id>()
  expect(Schema.encodeSync(Model.Catalog)(catalog)).toStrictEqual(input)
})

test("model metadata distinguishes unknown efforts from no explicit effort", () => {
  const id = Model.Id.make("chat")
  expect(Model.Info.make({ id })).toStrictEqual({ id })
  expect(Model.Info.make({ id, reasoningEfforts: [] })).toStrictEqual({ id, reasoningEfforts: [] })
  expect(Model.Catalog.make([])).toStrictEqual([])
})

test("catalog errors point to the repeated ID even when model metadata differs", () => {
  const decode = Schema.decodeUnknownSync(Model.Catalog)
  expect(() => decode([{ id: "chat" }, { id: "chat", name: "Other" }]))
    .toThrow(/Duplicate model ID "chat".*\[1\]\["id"\]/s)
})

test("catalog entries reject blank or padded strings and repeated efforts", () => {
  const valid = Schema.is(Model.Info)
  for (const value of ["", "  ", " chat", "chat\n"]) {
    expect(valid({ id: value })).toBe(false)
    expect(valid({ id: "chat", name: value })).toBe(false)
    expect(valid({ id: "chat", reasoningEfforts: [value] })).toBe(false)
  }
  expect(valid({ id: "chat", reasoningEfforts: ["high", "off", "high"] })).toBe(false)
})

test("each declared token limit must be a positive safe integer", () => {
  const valid = Schema.is(Model.Info)
  for (const key of ["contextWindow", "maxInputTokens", "maxOutputTokens"]) {
    expect(valid({ id: "chat", [key]: Number.MAX_SAFE_INTEGER })).toBe(true)
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "32", null]) {
      expect(valid({ id: "chat", [key]: value })).toBe(false)
    }
  }
})
