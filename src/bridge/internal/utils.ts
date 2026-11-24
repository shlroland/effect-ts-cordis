import { Effect } from "effect"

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

/** Lift a Cordis listener return value (sync or Promise) into an Effect. */
export const toEffect = (result: unknown): Effect.Effect<unknown> => {
  if (result !== null && typeof result === "object" && "then" in result) {
    return Effect.promise(() => result as Promise<unknown>)
  }
  return Effect.succeed(result)
}
