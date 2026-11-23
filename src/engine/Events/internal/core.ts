import { Context, Effect, HashMap, Option, Ref, Scope } from "effect"

/**
 * Event name → payload table.
 * Concrete maps are plain interfaces (no index signature required).
 * Default open table is {@link OpenEventsMap}.
 */
export type EventsMap = object

/** Open table: any string name, `unknown` payload. */
export type OpenEventsMap = Record<string, unknown>

type Handler = (payload: unknown) => Effect.Effect<unknown, unknown>

interface Entry {
  readonly id: symbol
  readonly run: Handler
}

type ListenerMap = HashMap.HashMap<string, ReadonlyArray<Entry>>

/**
 * Typed event hub. Default `M` is open (`string` → `unknown`).
 * Narrow with `make<AppEvents>()` or `typed<AppEvents>(ev)`.
 */
export interface Events<M extends EventsMap = OpenEventsMap> {
  readonly on: <K extends keyof M & string>(
    name: K,
    handler: (payload: M[K]) => Effect.Effect<unknown, unknown>
  ) => Effect.Effect<void, never, Scope.Scope>
  readonly emit: <K extends keyof M & string>(
    name: K,
    payload: M[K]
  ) => Effect.Effect<void>
}

/** Context tag — always the open map; tighten after `yield*` via {@link typed}. */
export const Events: Context.Service<Events, Events> = Context.Service(
  "effect-ts-cordis/Events"
)

/** Zero-cost cast from the open Context service to a concrete event table. */
export const typed = <M extends EventsMap>(events: Events): Events<M> => events as Events<M>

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

    return { on, emit } as Events<M>
  })

/** Create a hub. Pass `M` to lock event names/payloads at the call site. */
export const make = <M extends EventsMap = OpenEventsMap>(): Effect.Effect<Events<M>> => makeHub<M>()
