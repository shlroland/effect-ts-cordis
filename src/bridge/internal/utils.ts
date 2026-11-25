import { Effect, Predicate } from "effect"

const CordisArgsBrand = Symbol.for("effect-ts-cordis/CordisArgs")

/** Multi-arg Cordis emit payload (e.g. `internal/status(fiber, oldState)`). */
export type CordisArgs = {
  readonly [CordisArgsBrand]: true
  readonly args: ReadonlyArray<any>
}

export const cordisArgs = (...args: Array<any>): CordisArgs => ({
  [CordisArgsBrand]: true,
  args
})

export const isCordisArgs = (value: unknown): value is CordisArgs =>
  typeof value === "object" && value !== null && CordisArgsBrand in value

export const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  Predicate.isObject(value) && Predicate.isNotNullish(value) && "then" in value

/** Lift a Cordis listener return value (sync or Promise) into an Effect. */
export const toEffect = (result: unknown): Effect.Effect<unknown> => {
  if (isThenable(result)) {
    return Effect.promise(() => Promise.resolve(result))
  }
  return Effect.succeed(result)
}

/** Cordis effect disposer: sync or async cleanup. */
export type CordisDisposable = () => void | PromiseLike<void>

/**
 * Cordis `fiber.effect` body result (V1): disposer, promise of disposer, or empty.
 * Generators deferred.
 */
export type CordisEffectResult =
  | void
  | CordisDisposable
  | PromiseLike<void | CordisDisposable>

/** Run a Cordis disposer to completion (sync or Promise). */
export const runDisposable = (dispose: CordisDisposable): Effect.Effect<void> =>
  Effect.suspend(() => {
    const result = dispose()
    return isThenable(result) ? Effect.promise(() => Promise.resolve(result)) : Effect.void
  })
