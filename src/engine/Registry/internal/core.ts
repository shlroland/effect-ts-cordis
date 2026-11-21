import { Context, Effect, HashSet, Layer, Option, Ref, Schema, type Stream } from "effect"
import * as Revision from "./revision.ts"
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
  readonly isTearingDown: <I, S>(tag: Context.Key<I, S>) => Effect.Effect<boolean>
}

/** Effect Context tag for the app-scoped Registry (one per runtime tree). */
export const Registry: Context.Service<Registry, Registry> = Context.Service(
  "effect-ts-cordis/Registry"
)

export const make: Effect.Effect<Registry> = Effect.gen(function*() {
  const revision = yield* Revision.Revision

  const store = yield* Ref.make(Context.empty() as Context.Context<any>)
  const tearingDownRef = yield* Ref.make(HashSet.empty<Context.Key<any, any>>())

  const provide = <I, S>(tag: Context.Key<I, S>, value: S): Effect.Effect<void> =>
    Effect.gen(function*() {
      yield* Ref.update(store, (ctx) => Context.add(ctx, tag, value))
      yield* revision.increment()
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
      yield* Ref.update(tearingDownRef, (tearingDown) => HashSet.add(tearingDown, tag))
      yield* revision.increment()

      yield* Ref.update(store, Context.omit(tag))
      yield* Ref.update(tearingDownRef, (set) => HashSet.remove(set, tag))
      yield* revision.increment()
    })

  const changes = revision.changes
  const isTearingDown = <I2, S2>(tag: Context.Key<I2, S2>) =>
    Ref.get(tearingDownRef).pipe(Effect.map((set) => HashSet.has(set, tag)))

  return { provide, get, unregister, changes, isTearingDown }
}).pipe(Effect.provide(Revision.layer))

/** Default Layer: construct a Registry and bind it to {@link Registry}. */
export const layer: Layer.Layer<Registry> = Layer.effect(Registry, make)
