import { Context, Effect, HashMap, Option, Ref, Scope } from "effect"
import type { EventMap } from "../EventMap.ts"

/**
 * Constraint for event tables. Prefer ambient {@link EventMap} or a local interface.
 */
export type EventsMap = object

/** Open table: any string name, `unknown` payload (escape hatch; skips ambient typing). */
export type OpenEventsMap = Record<string, unknown>

type Handler = (payload: unknown) => Effect.Effect<unknown, unknown>

interface Entry {
  readonly id: symbol
  readonly run: Handler
}

type ListenerMap = HashMap.HashMap<string, ReadonlyArray<Entry>>

/**
 * Typed event hub. Default `M` is ambient {@link EventMap} (declaration-mergeable).
 * Narrow further with `make<LocalMap>()` / `typed<LocalMap>()`, or open with `OpenEventsMap`.
 */
export interface Events<M extends EventsMap = EventMap> {
  readonly on: <K extends keyof M & string>(
    name: K,
    handler: (payload: M[K]) => Effect.Effect<unknown, unknown>
  ) => Effect.Effect<void, never, Scope.Scope>
  readonly emit: <K extends keyof M & string>(
    name: K,
    payload: M[K]
  ) => Effect.Effect<void>
  readonly parallel: <K extends keyof M & string>(
    name: K,
    payload: M[K]
  ) => Effect.Effect<void, unknown>
  readonly serial: <K extends keyof M & string>(
    name: K,
    payload: M[K]
  ) => Effect.Effect<void, unknown>
}

/**
 * Context tag — defaults to ambient {@link EventMap}.
 * After plugins merge into `EventMap`, `yield* Events` is already typed (no `typed()` needed).
 */
export const Events: Context.Service<Events, Events> = Context.Service(
  "effect-ts-cordis/Events"
)

/** Zero-cost cast when you need a local table or {@link OpenEventsMap} instead of ambient. */
export const typed = <M extends EventsMap>(events: Events): Events<M> => events as unknown as Events<M>

const makeHub = <M extends EventsMap>(): Effect.Effect<Events<M>> =>
  Effect.gen(function*() {
    const listeners = yield* Ref.make<ListenerMap>(HashMap.empty())

    const on = <K extends keyof M & string>(
      name: K,
      handler: (payload: M[K]) => Effect.Effect<unknown, unknown>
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

    const parallel = <K extends keyof M & string>(
      name: K,
      payload: M[K]
    ): Effect.Effect<void, unknown> =>
      Effect.gen(function*() {
        const map = yield* Ref.get(listeners)
        const entries = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
        // Await all handlers (unlike emit). First failure fails the whole call.
        yield* Effect.forEach(
          entries,
          (entry) => entry.run(payload),
          { concurrency: "unbounded" }
        )
      })

    const serial = <K extends keyof M & string>(
      name: K,
      payload: M[K]
    ): Effect.Effect<void, unknown> =>
      Effect.gen(function*() {
        const map = yield* Ref.get(listeners)
        const entries = Option.getOrElse(HashMap.get(map, name), (): ReadonlyArray<Entry> => [])
        // Await all handlers (unlike emit). First failure fails the whole call.
        yield* Effect.forEach(
          entries,
          (entry) => entry.run(payload),
          { concurrency: 1 }
        )
      })

    return { on, emit, parallel, serial } as unknown as Events<M>
  })

/** Create a hub. Default table is ambient {@link EventMap}. */
export const make = <M extends EventsMap = EventMap>(): Effect.Effect<Events<M>> => makeHub<M>()
