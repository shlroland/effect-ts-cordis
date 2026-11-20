import { Context, Effect, Layer, Option, Ref, Schema } from "effect"

export class ServiceNotFound extends Schema.TaggedError<ServiceNotFound>()("ServiceNotFound", {
  /** Context / Plugin service key string (`tag.key`). */
  key: Schema.String
}) {}

/**
 * Default-realm service table for S1+S2.
 * Keys are `Context.Key` / `Plugin.service` tags (Effect Context identity = `tag.key`).
 * Notify / owner Instance / isolate realms come later.
 */
export interface Registry {
  readonly provide: <I, S>(
    tag: Context.Key<I, S>,
    value: S
  ) => Effect.Effect<void>
  readonly get: <I, S>(tag: Context.Key<I, S>) => Effect.Effect<S, ServiceNotFound>
  readonly unregister: <I, S>(tag: Context.Key<I, S>) => Effect.Effect<void>
}

/** Effect Context tag for the app-scoped Registry (one per runtime tree). */
export const RegistryTag = Context.Service<Registry>("effect-ts-cordis/Registry")

export const createRegistry = Effect.fnUntraced(function*(): Effect.fn.Return<Registry> {
  const store = yield* Ref.make(Context.empty() as Context.Context<any>)

  const provide = <I, S>(tag: Context.Key<I, S>, value: S): Effect.Effect<void> =>
    Ref.update(store, (ctx) => Context.add(ctx, tag, value))

  const get = <I, S>(tag: Context.Key<I, S>): Effect.Effect<S, ServiceNotFound> =>
    Effect.gen(function*() {
      const ctx = yield* Ref.get(store)
      return yield* Option.match(Context.getOption(ctx, tag), {
        onNone: () => new ServiceNotFound({ key: tag.key }),
        onSome: (value) => Effect.succeed(value)
      })
    })

  const unregister = <I, S>(tag: Context.Key<I, S>): Effect.Effect<void> => Ref.update(store, Context.omit(tag))

  return { provide, get, unregister }
})

/** Default Layer: construct a Registry and bind it to {@link RegistryTag}. */
export const RegistryLive = Layer.effect(RegistryTag, createRegistry())
