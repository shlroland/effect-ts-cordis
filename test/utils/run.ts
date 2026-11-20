import { Effect } from "effect"

export const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect)
