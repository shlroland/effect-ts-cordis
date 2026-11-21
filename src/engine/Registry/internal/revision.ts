import { Context, Effect, Layer, type Stream, SubscriptionRef } from "effect"

export interface Revision {
  readonly get: () => Effect.Effect<number>
  readonly increment: () => Effect.Effect<void>
  readonly changes: Stream.Stream<number>
}

export const Revision: Context.Service<Revision, Revision> = Context.Service("effect-ts-cordis/Registry/Revision")

export const make: Effect.Effect<Revision> = Effect.gen(function*() {
  const revisionRef = yield* SubscriptionRef.make(0)
  const get = () =>
    Effect.gen(function*() {
      return yield* SubscriptionRef.get(revisionRef)
    })
  const increment = () =>
    Effect.gen(function*() {
      yield* SubscriptionRef.update(revisionRef, (revision) => revision + 1)
    })
  const changes = SubscriptionRef.changes(revisionRef)
  return { get, increment, changes }
})

export const layer: Layer.Layer<Revision> = Layer.effect(Revision, make)
