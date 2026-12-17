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
