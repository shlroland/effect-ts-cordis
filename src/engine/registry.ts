import { Effect, HashMap, Option, Ref, Schema } from "effect"

export class ServiceNotFound extends Schema.TaggedError<ServiceNotFound>()("ServiceNotFound", {
  name: Schema.String
}) {}

export interface Registry {
  readonly provide: <A>(name: string, value: A) => Effect.Effect<void>
  readonly get: <A = unknown>(name: string) => Effect.Effect<A, ServiceNotFound>
  readonly unregister: (name: string) => Effect.Effect<void>
}

/**
 * Default-realm service table for S1+S2.
 * Keys are service names; values are opaque implementations.
 * Notify / owner Instance / isolate realms come later.
 */
export const createRegistry = Effect.fnUntraced(function*(): Effect.fn.Return<Registry> {
  const store = yield* Ref.make(HashMap.empty<string, unknown>())

  const provide = <A>(name: string, value: A): Effect.Effect<void> =>
    Ref.update(store, HashMap.set(name, value as unknown))

  const get = <A = unknown>(name: string): Effect.Effect<A, ServiceNotFound> =>
    Effect.gen(function*() {
      const map = yield* Ref.get(store)
      return yield* Option.match(HashMap.get(map, name), {
        onNone: () => new ServiceNotFound({ name }),
        onSome: (value) => Effect.succeed(value as A)
      })
    })

  const unregister = (name: string): Effect.Effect<void> => Ref.update(store, HashMap.remove(name))

  return { provide, get, unregister }
})
