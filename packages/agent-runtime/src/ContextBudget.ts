import { Effect, Schema } from "effect"
import * as Model from "./Model.ts"

export const RequestBudget = Schema.Struct({
  contextWindow: Schema.Number,
  outputReserve: Schema.Number,
  safetyMargin: Schema.optionalKey(Schema.Number)
})
export type RequestBudget = typeof RequestBudget.Type

export type Unit = "tokens" | "bytes"

export interface InputCapacity {
  readonly unit: Unit
  readonly contextWindow: number
  readonly outputReserve: number
  readonly safetyMargin: number
  readonly available: number
}

export class ContextBudgetError extends Schema.TaggedError<ContextBudgetError>()("ContextBudgetError", {
  message: Schema.String
}) {}

const isModelInfo = Schema.is(Model.Info)
const isBudgetValue = Schema.is(Schema.Natural)

/** Resolve the input capacity in the host's measurement unit. */
export const resolve = Effect.fnUntraced(function*(
  budget: RequestBudget,
  { unit = "tokens", model: declaredModel }: { readonly unit?: Unit; readonly model?: Model.Info | undefined } = {}
): Effect.fn.Return<InputCapacity, ContextBudgetError> {
  const model = unit === "tokens" ? declaredModel : undefined
  if (model !== undefined && !isModelInfo(model)) {
    return yield* new ContextBudgetError({ message: "Invalid model metadata" })
  }
  const contextWindow = Math.min(budget.contextWindow, model?.contextWindow ?? budget.contextWindow)
  const safetyMargin = budget.safetyMargin ?? Math.ceil(contextWindow * 0.05)
  const { outputReserve } = budget
  if (![budget.contextWindow, outputReserve, safetyMargin].every(isBudgetValue)) {
    return yield* new ContextBudgetError({ message: "Invalid request budget" })
  }
  const remaining = contextWindow - outputReserve - safetyMargin
  const available = Math.min(remaining, model?.maxInputTokens ?? remaining)
  if (available <= 0) return yield* new ContextBudgetError({ message: "No input budget remains" })
  return { unit, contextWindow, outputReserve, safetyMargin, available }
})

/** Check that an explicit provider output cap fits the reserved token space. */
export const checkOutputReserve = Effect.fnUntraced(function*(
  capacity: InputCapacity,
  maxOutputTokens?: number
): Effect.fn.Return<void, ContextBudgetError> {
  if (capacity.unit === "tokens" && maxOutputTokens !== undefined && maxOutputTokens > capacity.outputReserve) {
    return yield* new ContextBudgetError({
      message: `maxOutputTokens ${maxOutputTokens} exceeds the output reserve of ${capacity.outputReserve}`
    })
  }
})
