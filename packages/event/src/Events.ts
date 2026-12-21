import { Context, Effect, HashMap, Option, Predicate, Ref, Scope } from "effect"
import type { EventMap } from "./EventMap.ts"

export type { EventMap } from "./EventMap.ts"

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

declare const Spec: unique symbol
declare const GroupMap: unique symbol

class Definition<Key extends string | symbol, Payload, Error = never> {
  declare readonly [Spec]: EventSpec<Payload, Error>
  readonly key: Key

  constructor(key: Key) {
    this.key = key
  }
}

export type { Definition }

/** Infer the literal name separately from the payload and listener error. */
export const define =
  <Payload, Error = never>() =>
  <const Key extends string | symbol>(
    key: Key & (string extends Key ? never : symbol extends Key ? never : unknown)
  ): Definition<Key, Payload, Error> => new Definition<Key, Payload, Error>(key)

type Definitions = Readonly<Record<PropertyKey, Definition<string | symbol, unknown, unknown>>>

type MapOf<D extends Definitions> = {
  readonly [Event in D[keyof D] as Event["key"]]: Event[typeof Spec]
}

export type Group<D extends Definitions> =
  & {
    readonly [Name in keyof D]: D[Name]["key"]
  }
  & { readonly [GroupMap]: MapOf<D> }

/** Derive a local or ambient hook table from a group or its original definitions. */
export type ToEventMap<T extends Definitions | { readonly [GroupMap]: object }> = T extends
  { readonly [GroupMap]: infer M } ? M : T extends Definitions ? MapOf<T> : never

/** Expose only dispatch keys at runtime. The event contracts stay on the group type. */
export function group<const D extends Definitions>(definitions: D): Group<D> {
  const keys = new Set<string | symbol>()
  const entries = Reflect.ownKeys(definitions).map((name) => {
    const { key } = definitions[name]!
    if (keys.has(key)) throw new TypeError(`Duplicate event key: ${String(key)}`)
    keys.add(key)
    return [name, key] as const
  })
  return Object.freeze(Object.fromEntries(entries)) as Group<D>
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
  ) => Effect.Effect<
    ReadonlyArray<
      (payload: EventPayload<M, K>, next?: () => Effect.Effect<unknown, unknown>) => Effect.Effect<unknown, unknown>
    >
  >
  readonly emit: <K extends keyof M & (string | symbol)>(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<void>
  readonly parallel: <K extends keyof M & (string | symbol)>(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<void, EventError<M, K>>
  readonly serial: <K extends keyof M & (string | symbol)>(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<void, EventError<M, K>>
  readonly bail: <K extends keyof M & (string | symbol)>(
    name: K,
    payload: EventPayload<M, K>
  ) => Effect.Effect<Option.Option<unknown>, EventError<M, K>>
  readonly waterfall: <K extends keyof M & (string | symbol)>(
    name: K,
    payload: EventPayload<M, K>,
    inner: () => Effect.Effect<unknown, EventError<M, K>>
  ) => Effect.Effect<unknown, EventError<M, K>>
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
      Effect.map(
        Ref.get(listeners),
        (map) =>
          Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => []).filter((entry) =>
            entry.accepts(payload)
          )
      )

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
        let active = true
        let called = false
        const remove = Ref.update(listeners, (map) => {
          const prev = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
          const next = prev.filter((entry) => entry.id !== id)
          return next.length === 0 ? HashMap.remove(map, name) : HashMap.set(map, name, next)
        })
        const handlerEffect = handler as Handler
        const accepts = (payload: unknown) => active && !called && options?.filter?.(payload) !== false
        const run: Handler = (payload, next) =>
          Effect.suspend(() => {
            if (!active || called) return next?.() ?? Effect.void
            if (!options?.once) return handlerEffect(payload, next)
            called = true
            return remove.pipe(
              Effect.andThen(Effect.suspend(() => active ? handlerEffect(payload, next) : next?.() ?? Effect.void))
            )
          })
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            active = false
          }).pipe(Effect.andThen(remove))
        )
        yield* Ref.update(listeners, (map) => {
          if (!active) return map
          const prev = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
          const entry = { id, run, accepts }
          return HashMap.set(map, name, options?.prepend ? [entry, ...prev] : [...prev, entry])
        })
      }).pipe(Effect.uninterruptible)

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

    const parallel = (name: string | symbol, payload: unknown) =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
        yield* Effect.forEach(
          entries,
          (entry) => entry.run(payload),
          { concurrency: "unbounded" }
        )
      })

    const serial = (name: string | symbol, payload: unknown) =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
        yield* Effect.forEach(
          entries,
          (entry) => entry.run(payload),
          { concurrency: 1 }
        )
      })

    const bail = (name: string | symbol, payload: unknown) =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
        for (const entry of entries) {
          const value = yield* entry.run(payload)
          if (isBailed(value)) {
            return Option.some(value)
          }
        }
        return Option.none()
      })

    const waterfall = (name: string | symbol, payload: unknown, inner: () => Effect.Effect<unknown, unknown>) =>
      Effect.gen(function*() {
        const entries = yield* matching(name, payload)
        const dispatch = (index: number): Effect.Effect<unknown, unknown> =>
          Effect.suspend(() => {
            const entry = entries[index]
            if (!entry) return inner()
            let called = false
            let started = false
            const next = (): Effect.Effect<unknown, unknown> => {
              if (called) {
                return Effect.die(new Error("next() called multiple times"))
              }
              called = true
              return Effect.suspend(() => {
                if (started) return Effect.die(new Error("waterfall continuation executed multiple times"))
                started = true
                return dispatch(index + 1)
              })
            }
            return entry.run(payload, next)
          })

        return yield* dispatch(0)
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
