import { Effect, type Scope } from "effect"
import * as ContextBudget from "./ContextBudget.ts"
import type { Llm, LlmError } from "./Llm.ts"
import type * as Model from "./Model.ts"
import { type Session, SessionError } from "./Session.ts"

export interface PrepareBudget {
  readonly capacity: ContextBudget.InputCapacity
  readonly estimateText: (text: string) => Effect.Effect<number, SessionError>
}

export interface BudgetContext {
  readonly session: Session
  readonly model: Model.Ref
  readonly maxOutputTokens?: number | undefined
}

export interface BudgetSettings {
  readonly budget: ContextBudget.RequestBudget
  readonly unit: ContextBudget.Unit
  readonly estimateText: PrepareBudget["estimateText"]
}

export type BudgetPolicy = (context: BudgetContext) => Effect.Effect<BudgetSettings | undefined, SessionError>

export interface StepBudget {
  readonly model: Model.Ref
  readonly catalog: Model.Catalog
  readonly policy: BudgetPolicy
  readonly view: PrepareBudget
}

// Runtime and compaction may be mounted as separate profile entries. Use the
// shared Llm instance as the registration boundary instead of a second provider.
const policies = new WeakMap<typeof Llm.Service, BudgetPolicy>()

export const register = (
  llm: typeof Llm.Service,
  policy: BudgetPolicy
): Effect.Effect<void, SessionError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.suspend(() => {
      if (policies.has(llm)) {
        return Effect.fail(new SessionError({ message: "A context budget policy is already registered" }))
      }
      policies.set(llm, policy)
      return Effect.void
    }),
    () =>
      Effect.sync(() => {
        policies.delete(llm)
      })
  )

export const resolveStep = Effect.fnUntraced(function*(
  llm: typeof Llm.Service,
  context: BudgetContext
): Effect.fn.Return<StepBudget | undefined, SessionError | LlmError> {
  const policy = policies.get(llm)
  if (policy === undefined) return
  const model = Object.freeze({ ...context.model })
  const { maxOutputTokens } = context
  const settings = yield* policy({ ...context, model })
  if (settings === undefined) return
  const catalog = yield* llm.listModels(model.providerId)
  const capacity = yield* ContextBudget.resolve(settings.budget, {
    unit: settings.unit,
    model: catalog.find(({ id }) => id === model.id)
  }).pipe(Effect.mapError((error) => new SessionError({ message: error.message })))
  yield* ContextBudget.checkOutputReserve(capacity, maxOutputTokens).pipe(
    Effect.mapError((error) => new SessionError({ message: `${error.message} for ${model.providerId}/${model.id}` }))
  )
  return Object.freeze({
    model,
    catalog,
    policy,
    view: Object.freeze({ capacity: Object.freeze(capacity), estimateText: settings.estimateText })
  })
})
