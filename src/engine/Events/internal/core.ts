import { Context, Effect, HashMap, Option, Predicate, Ref, Scope } from "effect"
import type { EventMap } from "../EventMap.ts"

/**
 * Constraint for event tables. Prefer ambient {@link EventMap} or a local interface.
 */
export type EventsMap = object

/** Open table: any string name, `unknown` payload (escape hatch; skips ambient typing). */
export type OpenEventsMap = Record<string, unknown>

/**
 * Cordis-compatible bail predicate: stop when the value is not `null` / `false` / `undefined`.
 */
export const isBailed: Predicate.Predicate<unknown> = (value: unknown): boolean =>
  Predicate.isNotNullish(value) && value !== false

type Handler = (
  payload: unknown,
  next?: () => Effect.Effect<unknown, unknown>
) => Effect.Effect<unknown, unknown>

interface Entry {
  readonly id: symbol
  readonly run: Handler
}

type ListenerMap = HashMap.HashMap<string, ReadonlyArray<Entry>>

/**
 * Typed event hub.
 * - `M`: ambient {@link EventMap} (mergeable) or a local table / {@link OpenEventsMap}
 * - `E`: shared error channel for `on` handlers and default for `parallel` / `serial`
 *
 * Call-site: `parallel<MyError>(name, payload)` / `serial` / `bail` / `waterfall` narrow the
 * returned `E` (must extend hub `E`) so humans/agents can see and fill error types.
 * Runtime storage still erases handler `E`; the annotation is a type-level contract.
 *
 * `bail` runs handlers in order and stops on the first {@link isBailed} success value
 * (Effect async; Cordis sync exit is S6). Unlike our `serial`, later listeners are skipped.
 *
 * `waterfall` reuses the same `on` table; handlers may take an optional `next` continuation.
 * Calling `next` advances the chain; omitting it vetoes downstream listeners and `inner`.
 */
export interface Events<M extends EventsMap = EventMap, E = unknown> {
  readonly on: <K extends keyof M & string>(
    name: K,
    handler: (
      payload: M[K],
      next?: () => Effect.Effect<unknown, E>
    ) => Effect.Effect<unknown, E>
  ) => Effect.Effect<void, never, Scope.Scope>
  readonly emit: <K extends keyof M & string>(
    name: K,
    payload: M[K]
  ) => Effect.Effect<void>
  readonly parallel: <
    AE extends E = E,
    K extends keyof M & string = keyof M & string
  >(
    name: K,
    payload: M[K]
  ) => Effect.Effect<void, AE>
  readonly serial: <
    AE extends E = E,
    K extends keyof M & string = keyof M & string
  >(
    name: K,
    payload: M[K]
  ) => Effect.Effect<void, AE>
  readonly bail: <
    AE extends E = E,
    K extends keyof M & string = keyof M & string
  >(
    name: K,
    payload: M[K]
  ) => Effect.Effect<Option.Option<unknown>, AE>
  readonly waterfall: <
    AE extends E = E,
    A = unknown,
    K extends keyof M & string = keyof M & string
  >(
    name: K,
    payload: M[K],
    inner: () => Effect.Effect<A, AE>
  ) => Effect.Effect<A, AE>
}

/**
 * Context tag — defaults to ambient {@link EventMap} and `E = unknown`.
 * After plugins merge into `EventMap`, `yield* Events` is already name-typed.
 */
export const Events: Context.Service<Events, Events> = Context.Service(
  "effect-ts-cordis/Events"
)

/** Zero-cost cast when you need a local table, {@link OpenEventsMap}, and/or a tighter `E`. */
export const typed = <M extends EventsMap, E = unknown>(
  events: Events
): Events<M, E> => events as unknown as Events<M, E>

const makeHub = <M extends EventsMap, E = unknown>(): Effect.Effect<Events<M, E>> =>
  Effect.gen(function*() {
    const listeners = yield* Ref.make<ListenerMap>(HashMap.empty())

    const on = <K extends keyof M & string>(
      name: K,
      handler: (
        payload: M[K],
        next?: () => Effect.Effect<unknown, E>
      ) => Effect.Effect<unknown, E>
    ): Effect.Effect<void, never, Scope.Scope> =>
      Effect.gen(function*() {
        const scope = yield* Scope.Scope
        const id = Symbol(`events:${name}`)
        const run = handler as Handler
        yield* Ref.update(listeners, (map) => {
          const prev = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
          return HashMap.set(map, name, [...prev, { id, run }])
        })
        yield* Scope.addFinalizer(
          scope,
          Ref.update(listeners, (map) => {
            const prev = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
            const next = prev.filter((entry) => entry.id !== id)
            return next.length === 0
              ? HashMap.remove(map, name)
              : HashMap.set(map, name, next)
          })
        )
      })

    const emit = <K extends keyof M & string>(
      name: K,
      payload: M[K]
    ): Effect.Effect<void> =>
      Effect.gen(function*() {
        const map = yield* Ref.get(listeners)
        const entries = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
        for (const entry of entries) {
          yield* Effect.forkChild(Effect.ignore(entry.run(payload)))
        }
      })

    const parallel = <
      AE extends E = E,
      K extends keyof M & string = keyof M & string
    >(
      name: K,
      payload: M[K]
    ): Effect.Effect<void, AE> =>
      Effect.gen(function*() {
        const map = yield* Ref.get(listeners)
        const entries = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
        yield* Effect.forEach(
          entries,
          (entry) => entry.run(payload),
          { concurrency: "unbounded" }
        )
      }) as Effect.Effect<void, AE>

    const serial = <
      AE extends E = E,
      K extends keyof M & string = keyof M & string
    >(
      name: K,
      payload: M[K]
    ): Effect.Effect<void, AE> =>
      Effect.gen(function*() {
        const map = yield* Ref.get(listeners)
        const entries = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
        yield* Effect.forEach(
          entries,
          (entry) => entry.run(payload),
          { concurrency: 1 }
        )
      }) as Effect.Effect<void, AE>

    const bail = <
      AE extends E = E,
      K extends keyof M & string = keyof M & string
    >(
      name: K,
      payload: M[K]
    ): Effect.Effect<Option.Option<unknown>, AE> =>
      Effect.gen(function*() {
        const map = yield* Ref.get(listeners)
        const entries = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
        for (const entry of entries) {
          const value = yield* entry.run(payload)
          if (isBailed(value)) {
            return Option.some(value)
          }
        }
        return Option.none()
      }) as Effect.Effect<Option.Option<unknown>, AE>

    const waterfall = <
      AE extends E = E,
      A = unknown,
      K extends keyof M & string = keyof M & string
    >(
      name: K,
      payload: M[K],
      inner: () => Effect.Effect<A, AE>
    ): Effect.Effect<A, AE> =>
      Effect.gen(function*() {
        const map = yield* Ref.get(listeners)
        const entries = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
        let index = 0

        const dispatch = (): Effect.Effect<A, AE> =>
          Effect.suspend(() => {
            const entry = entries[index++]
            if (!entry) return inner()
            let called = false
            const next = (): Effect.Effect<A, AE> => {
              if (called) {
                return Effect.die(new Error("next() called multiple times"))
              }
              called = true
              return dispatch()
            }
            return entry.run(payload, next) as Effect.Effect<A, AE>
          })

        return yield* dispatch()
      })

    return { on, emit, parallel, serial, bail, waterfall } as unknown as Events<M, E>
  })

/** Create a hub. Defaults: ambient {@link EventMap}, `E = unknown`. */
export const make = <M extends EventsMap = EventMap, E = unknown>(): Effect.Effect<Events<M, E>> => makeHub<M, E>()
