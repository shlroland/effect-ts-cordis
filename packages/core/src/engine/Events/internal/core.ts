import { Context, Effect, HashMap, Option, Predicate, Ref, Scope } from "effect"
import type { EventMap } from "../EventMap.ts"

/**
 * Constraint for event tables. Prefer ambient {@link EventMap} or a local interface
 * whose values are `{ payload, error }` specs.
 */
export type EventsMap = object

/** One event's type contract (payload in, error channel out). */
export type EventSpec<Payload = unknown, Error = unknown> = {
  readonly payload: Payload
  readonly error: Error
}

/** Payload type for event `K` on table `M`. */
export type EventPayload<M, K extends keyof M> = M[K] extends { readonly payload: infer P } ? P
  : never

/** Error type for event `K` on table `M`. */
export type EventError<M, K extends keyof M> = M[K] extends { readonly error: infer E } ? E : never

/** Open table: any string name; payload/error both `unknown`. */
export type OpenEventsMap = {
  readonly [name: string | symbol]: EventSpec<unknown, unknown>
}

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
  readonly accepts: (payload: unknown) => boolean
}

export interface ListenerOptions {
  readonly prepend?: boolean | undefined
  readonly once?: boolean | undefined
  readonly filter?: ((payload: unknown) => boolean) | undefined
}

type ListenerMap = HashMap.HashMap<string | symbol, ReadonlyArray<Entry>>

/**
 * Typed event hub.
 * - `M`: ambient {@link EventMap} (mergeable) or a local `{ payload, error }` table /
 *   {@link OpenEventsMap}
 * - Per-event payload / error come from {@link EventPayload} / {@link EventError}
 *
 * Call-site: `parallel<K, AE>` etc. default `AE` to that event's error so humans/agents
 * see the declared failure type. Runtime storage still erases handler `E`.
 *
 * `bail` stops on the first {@link isBailed} success value (Effect async; Cordis sync → S6).
 * `waterfall` reuses the same `on` table; optional `next`; omit `next` to veto `inner`.
 */
export interface Events<M extends EventsMap = EventMap> {
  readonly on: <K extends keyof M & (string | symbol)>(
    name: K,
    handler: (
      payload: EventPayload<M, K>,
      next?: () => Effect.Effect<unknown, EventError<M, K>>
    ) => Effect.Effect<unknown, EventError<M, K>>,
    options?: ListenerOptions
  ) => Effect.Effect<void, never, Scope.Scope>
  readonly callbacks: <K extends keyof M & (string | symbol)>(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<ReadonlyArray<(payload: EventPayload<M, K>) => Effect.Effect<unknown, unknown>>>
  readonly emit: <K extends keyof M & (string | symbol)>(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<void>
  readonly parallel: <
    K extends keyof M & (string | symbol),
    AE extends EventError<M, K> = EventError<M, K>
  >(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<void, AE>
  readonly serial: <
    K extends keyof M & (string | symbol),
    AE extends EventError<M, K> = EventError<M, K>
  >(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<void, AE>
  readonly bail: <
    K extends keyof M & (string | symbol),
    AE extends EventError<M, K> = EventError<M, K>
  >(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<Option.Option<unknown>, AE>
  readonly waterfall: <
    K extends keyof M & (string | symbol),
    A = unknown,
    AE extends EventError<M, K> = EventError<M, K>
  >(
    name: K,
    payload: EventPayload<M, K>,
    inner: () => Effect.Effect<A, AE>
  ) => Effect.Effect<A, AE>
}

/**
 * Context tag — defaults to ambient {@link EventMap}.
 * After plugins merge into `EventMap`, `yield* Events` is already name-typed.
 */
export const Events: Context.Service<Events, Events> = Context.Service(
  "effect-ts-cordis/Events"
)

/** Zero-cost cast when you need a local table or {@link OpenEventsMap}. */
export const typed = <M extends EventsMap>(events: Events): Events<M> => events as unknown as Events<M>

/**
 * Prefer ambient {@link EventMap} + `yield* Events` when possible.
 * Narrow a Context hub to a local map: `const ev = yield* Events.as<AppEvents>()`.
 */
export const as = <M extends EventsMap>(): Effect.Effect<Events<M>, never, Events> =>
  Effect.map(Events, (ev) => typed<M>(ev))

const makeHub = <M extends EventsMap>(): Effect.Effect<Events<M>> =>
  Effect.gen(function*() {
    const listeners = yield* Ref.make<ListenerMap>(HashMap.empty())

    const matching = (name: string | symbol, payload: unknown) =>
      Effect.map(Ref.get(listeners), (map) =>
        Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => []).filter((entry) =>
          entry.accepts(payload)
        ))

    const on = <K extends keyof M & (string | symbol)>(
      name: K,
      handler: (
        payload: EventPayload<M, K>,
        next?: () => Effect.Effect<unknown, EventError<M, K>>
      ) => Effect.Effect<unknown, EventError<M, K>>,
      options?: ListenerOptions
    ): Effect.Effect<void, never, Scope.Scope> =>
      Effect.gen(function*() {
        const scope = yield* Scope.Scope
        const id = Symbol(
          typeof name === "string" || typeof name === "number"
            ? `events:${name}`
            : "events"
        )
        const remove = Ref.update(listeners, (map) => {
          const prev = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
          const next = prev.filter((entry) =>
            entry.id !== id
          )
          return next.length === 0 ? HashMap.remove(map, name) : HashMap.set(map, name, next)
        })
        const handlerEffect = handler as Handler
        let called = false
        const accepts = (payload: unknown) => !called && options?.filter?.(payload) !== false
        const run: Handler = options?.once
          ? (payload, next) =>
            Effect.suspend(() => {
              if (called) return next?.() ?? Effect.void
              called = true
              return remove.pipe(Effect.andThen(Effect.suspend(() => handlerEffect(payload, next))))
            })
          : handlerEffect
        yield* Ref.update(listeners, (map) => {
          const prev = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
          const entry = { id, run, accepts }
          return HashMap.set(map, name, options?.prepend ? [entry, ...prev] : [...prev, entry])
        })
        yield* Scope.addFinalizer(scope, remove)
      })

    const emit = <K extends keyof M & (string | symbol)>(
      name: K,
      payload: EventPayload<M, K>
    ): Effect.Effect<void> =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
        for (const entry of entries) {
          yield* Effect.forkDetach(Effect.ignore(Effect.suspend(() => entry.run(payload))), { startImmediately: true })
        }
      })

    const parallel = <
      K extends keyof M & (string | symbol),
      AE extends EventError<M, K> = EventError<M, K>
    >(
      name: K,
      payload: EventPayload<M, K>
    ): Effect.Effect<void, AE> =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
        yield* Effect.forEach(
          entries,
          (entry) => entry.run(payload),
          { concurrency: "unbounded" }
        )
      }) as Effect.Effect<void, AE>

    const serial = <
      K extends keyof M & (string | symbol),
      AE extends EventError<M, K> = EventError<M, K>
    >(
      name: K,
      payload: EventPayload<M, K>
    ): Effect.Effect<void, AE> =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
        yield* Effect.forEach(
          entries,
          (entry) => entry.run(payload),
          { concurrency: 1 }
        )
      }) as Effect.Effect<void, AE>

    const bail = <
      K extends keyof M & (string | symbol),
      AE extends EventError<M, K> = EventError<M, K>
    >(
      name: K,
      payload: EventPayload<M, K>
    ): Effect.Effect<Option.Option<unknown>, AE> =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
        for (const entry of entries) {
          const value = yield* entry.run(payload)
          if (isBailed(value)) {
            return Option.some(value)
          }
        }
        return Option.none()
      }) as Effect.Effect<Option.Option<unknown>, AE>

    const waterfall = <
      K extends keyof M & (string | symbol),
      A = unknown,
      AE extends EventError<M, K> = EventError<M, K>
    >(
      name: K,
      payload: EventPayload<M, K>,
      inner: () => Effect.Effect<A, AE>
    ): Effect.Effect<A, AE> =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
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

    return {
      on,
      callbacks: (name, payload) => Effect.map(matching(name, payload), (entries) => entries.map(({ run }) => run)),
      emit,
      parallel,
      serial,
      bail,
      waterfall
    } as Events<M>
  })

/** Create a hub. Default table is ambient {@link EventMap}. */
export const make = <M extends EventsMap = EventMap>(): Effect.Effect<Events<M>> => makeHub<M>()
