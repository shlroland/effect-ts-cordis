import { Context, Effect, Layer, Option, Ref, Schema, type Stream, SubscriptionRef } from "effect"

export class ServiceNotFound extends Schema.TaggedError<ServiceNotFound>()("ServiceNotFound", {
  /** Context / Plugin service key string (`tag.key`). */
  key: Schema.String
}) {}

/**
 * Default-realm service table for S1+S2.
 * Keys are `Context.Key` / `Plugin.service` tags (Effect Context identity = `tag.key`).
 * `changes` bumps a revision on provide/unregister for Instance supervisors.
 * Owner Instance / isolate realms come later.
 *
 * Same dual as `Effect.Effect` / `Scope.Scope` / `Clock.Clock`:
 * - type: `Registry.Registry`
 * - tag:  `Registry.Registry` (yield / provide)
 * - ctor: `Registry.make`
 * - layer: `Registry.layer`
 */
export interface Registry {
  readonly provide: <I, S>(
    tag: Context.Key<I, S>,
    value: S
  ) => Effect.Effect<void>
  readonly get: <I, S>(tag: Context.Key<I, S>) => Effect.Effect<S, ServiceNotFound>
  readonly unregister: <I, S>(tag: Context.Key<I, S>) => Effect.Effect<void>
  readonly changes: Stream.Stream<number>
}

/** Effect Context tag for the app-scoped Registry (one per runtime tree). */
export const Registry: Context.Service<Registry, Registry> = Context.Service(
  "effect-ts-cordis/Registry"
)

export const make: Effect.Effect<Registry> = Effect.gen(function*() {
  const store = yield* Ref.make(Context.empty() as Context.Context<any>)
  const revisionRef = yield* SubscriptionRef.make(0)

  const provide = <I, S>(tag: Context.Key<I, S>, value: S): Effect.Effect<void> =>
    Effect.gen(function*() {
      yield* Ref.update(store, (ctx) => Context.add(ctx, tag, value))
      yield* SubscriptionRef.update(revisionRef, (revision) => revision + 1)
    })

  const get = <I, S>(tag: Context.Key<I, S>): Effect.Effect<S, ServiceNotFound> =>
    Effect.gen(function*() {
      const ctx = yield* Ref.get(store)
      return yield* Option.match(Context.getOption(ctx, tag), {
        onNone: () => new ServiceNotFound({ key: tag.key }),
        onSome: (value) => Effect.succeed(value)
      })
    })

  const unregister = <I, S>(tag: Context.Key<I, S>): Effect.Effect<void> =>
    Effect.gen(function*() {
      yield* Ref.update(store, Context.omit(tag))
      yield* SubscriptionRef.update(revisionRef, (revision) => revision + 1)
    })

  return { provide, get, unregister, changes: SubscriptionRef.changes(revisionRef) }
})

/** Default Layer: construct a Registry and bind it to {@link Registry}. */
export const layer: Layer.Layer<Registry> = Layer.effect(Registry, make)
