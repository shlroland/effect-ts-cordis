import { ContextBudget, Model } from "@etsc/agent-runtime"
import { inputLimits, type RequestBudget } from "@etsc/context-compaction"
import type { EstimateUnit } from "@etsc/token-meter"
import { expect, expectTypeOf, test } from "bun:test"
import { Effect, Schema } from "effect"

const id = Model.Id.make("chat")

test("the shared budget schema and unit retain the existing public types", () => {
  expectTypeOf<RequestBudget>().toEqualTypeOf<ContextBudget.RequestBudget>()
  expectTypeOf<EstimateUnit>().toEqualTypeOf<ContextBudget.Unit>()
  const budget = { contextWindow: 8192, outputReserve: 512, safetyMargin: 0 }
  expect(Schema.decodeUnknownSync(ContextBudget.RequestBudget)(budget)).toEqual(budget)
  expect(Schema.decodeUnknownSync(ContextBudget.RequestBudget)({ contextWindow: 8, outputReserve: 0 }))
    .toEqual({ contextWindow: 8, outputReserve: 0 })
})

test("capacity exposes the effective window, reserves and independent input limit", async () => {
  const capacity = await Effect.runPromise(
    ContextBudget.resolve(
      { contextWindow: 16384, outputReserve: 512 },
      { unit: "tokens", model: { id, contextWindow: 8192, maxInputTokens: 5000 } }
    )
  )
  expectTypeOf(capacity).toEqualTypeOf<ContextBudget.InputCapacity>()
  expect(capacity).toEqual({
    unit: "tokens",
    contextWindow: 8192,
    outputReserve: 512,
    safetyMargin: 410,
    available: 5000
  })
})

test("a larger model window and unknown input limits use the host capacity", async () => {
  const budget = { contextWindow: 4096, outputReserve: 512 }
  const expected: ContextBudget.InputCapacity = {
    unit: "tokens",
    contextWindow: 4096,
    outputReserve: 512,
    safetyMargin: 205,
    available: 3379
  }
  expect(await Effect.runPromise(ContextBudget.resolve(budget))).toEqual(expected)
  for (const model of [undefined, { id }, { id, maxOutputTokens: 128 }, { id, contextWindow: 8192 }]) {
    expect(await Effect.runPromise(ContextBudget.resolve(budget, { model }))).toEqual(expected)
  }
  expect(await Effect.runPromise(ContextBudget.resolve(budget, { model: { id, maxInputTokens: 1000 } })))
    .toEqual({ ...expected, available: 1000 })
})

test("byte budgets use host capacity without applying model token limits", async () => {
  const budget = { contextWindow: 4096, outputReserve: 512, safetyMargin: 0 }
  const model = { id, contextWindow: 128, maxInputTokens: 16 }
  expect(await Effect.runPromise(ContextBudget.resolve(budget, { unit: "bytes", model })))
    .toEqual({ unit: "bytes", ...budget, available: 3584 })
  expect(await Effect.runPromise(ContextBudget.resolve(budget, { unit: "bytes", model: { id, contextWindow: NaN } })))
    .toEqual({ unit: "bytes", ...budget, available: 3584 })
})

test("small windows round the default safety margin up and allow explicit zero reserves", async () => {
  expect(await Effect.runPromise(ContextBudget.resolve({ contextWindow: 2, outputReserve: 0 })))
    .toEqual({ unit: "tokens", contextWindow: 2, outputReserve: 0, safetyMargin: 1, available: 1 })
  expect(await Effect.runPromise(ContextBudget.resolve({ contextWindow: 1, outputReserve: 0, safetyMargin: 0 })))
    .toEqual({ unit: "tokens", contextWindow: 1, outputReserve: 0, safetyMargin: 0, available: 1 })
  expect(
    (await Effect.runPromise(ContextBudget.resolve({
      contextWindow: Number.MAX_SAFE_INTEGER,
      outputReserve: 0,
      safetyMargin: 0
    }))).available
  ).toBe(Number.MAX_SAFE_INTEGER)
})

test("invalid host budgets fail even when a smaller model window masks the supplied window", async () => {
  const budget = { contextWindow: 4096, outputReserve: 512, safetyMargin: 0 }
  const model = { id, contextWindow: 1000 }
  for (const key of ["contextWindow", "outputReserve", "safetyMargin"]) {
    for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const failure = await Effect.runPromise(
        Effect.flip(ContextBudget.resolve({ ...budget, [key]: value }, { model }))
      )
      expect(failure).toMatchObject({ _tag: "ContextBudgetError", message: "Invalid request budget" })
    }
  }
})

test("token capacity rejects invalid model declarations", async () => {
  const budget = { contextWindow: 4096, outputReserve: 512 }
  for (const key of ["contextWindow", "maxInputTokens", "maxOutputTokens"]) {
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const failure = await Effect.runPromise(Effect.flip(ContextBudget.resolve(budget, {
        model: { id, [key]: value }
      })))
      expect(failure).toMatchObject({ _tag: "ContextBudgetError", message: "Invalid model metadata" })
    }
  }
})

test("reserves must leave positive input space in the effective window", async () => {
  for (
    const [budget, model] of [
      [{ contextWindow: 0, outputReserve: 0 }, undefined],
      [{ contextWindow: 1, outputReserve: 0 }, undefined],
      [{ contextWindow: 8, outputReserve: 8, safetyMargin: 0 }, undefined],
      [{ contextWindow: 4096, outputReserve: 900, safetyMargin: 100 }, { id, contextWindow: 1000 }],
      [{ contextWindow: 4096, outputReserve: 900, safetyMargin: 101 }, { id, contextWindow: 1000 }]
    ] as const
  ) {
    const failure = await Effect.runPromise(Effect.flip(ContextBudget.resolve(budget, { model })))
    expect(failure).toMatchObject({ _tag: "ContextBudgetError", message: "No input budget remains" })
  }
})

test("explicit token output caps fit within the reserved space, including an exact fit", async () => {
  const capacity = await Effect.runPromise(ContextBudget.resolve({ contextWindow: 4096, outputReserve: 512 }))
  for (const maxOutputTokens of [undefined, 1, 511, 512]) {
    expect(await Effect.runPromise(ContextBudget.checkOutputReserve(capacity, maxOutputTokens))).toBeUndefined()
  }
  const failure = await Effect.runPromise(Effect.flip(ContextBudget.checkOutputReserve(capacity, 513)))
  expect(failure).toMatchObject({
    _tag: "ContextBudgetError",
    message: "maxOutputTokens 513 exceeds the output reserve of 512"
  })
})

test("zero token reserves and byte reserves preserve their distinct output cap semantics", async () => {
  const budget = { contextWindow: 4096, outputReserve: 0 }
  const tokens = await Effect.runPromise(ContextBudget.resolve(budget))
  expect(await Effect.runPromise(ContextBudget.checkOutputReserve(tokens))).toBeUndefined()
  expect(await Effect.runPromise(Effect.flip(ContextBudget.checkOutputReserve(tokens, 1)))).toMatchObject({
    _tag: "ContextBudgetError",
    message: "maxOutputTokens 1 exceeds the output reserve of 0"
  })
  const bytes = await Effect.runPromise(ContextBudget.resolve(budget, { unit: "bytes" }))
  expect(await Effect.runPromise(ContextBudget.checkOutputReserve(bytes, 1024))).toBeUndefined()
})

test("compaction thresholds derive from the shared capacity through the existing public API", async () => {
  for (const unit of ["tokens", "bytes"] as const) {
    for (const model of [undefined, { id, contextWindow: 4096 }, { id, maxInputTokens: 1000 }]) {
      for (
        const budget of [
          { contextWindow: 8192, outputReserve: 512 },
          { contextWindow: 2048, outputReserve: 256, safetyMargin: 0 },
          { contextWindow: 16384, outputReserve: 1024, safetyMargin: 100 }
        ]
      ) {
        const options = { unit, model }
        const capacity = await Effect.runPromise(ContextBudget.resolve(budget, options))
        const limits = await Effect.runPromise(inputLimits(budget, options))
        expect(limits).toEqual({
          available: capacity.available,
          margin: capacity.safetyMargin,
          threshold: capacity.available * 0.9,
          target: Math.floor(capacity.available * 0.75)
        })
      }
    }
  }
})
