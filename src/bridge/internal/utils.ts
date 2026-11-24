import { Effect } from "effect"

/** Lift a Cordis listener return value (sync or Promise) into an Effect. */
export const toEffect = (result: unknown): Effect.Effect<unknown> => {
  if (result !== null && typeof result === "object" && "then" in result) {
    return Effect.promise(() => result as Promise<unknown>)
  }
  return Effect.succeed(result)
}
