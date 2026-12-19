import { Events } from "@etsc/event"
import { Effect } from "effect"

const Changed = Symbol.for("test/hooks/changed")
const Hooks = Events.group({
  Started: Events.define<{ id: string }>()("test/hooks/started"),
  Changed: Events.define<number, "rejected">()(Changed)
})

declare module "@etsc/event/event-map" {
  interface EventMap extends Events.ToEventMap<typeof Hooks> {}
}

declare const events: Events.Events
const started: "test/hooks/started" = Hooks.Started
const changed: typeof Changed = Hooks.Changed
const result: Effect.Effect<void, "rejected"> = events.serial(changed, 1)
void result
void events.on(started, (input) => Effect.log(input.id.toUpperCase()))
void events.on(Hooks.Changed, () => Effect.fail("rejected" as const))
type Handler<K extends typeof started | typeof changed> = Parameters<typeof events.on<K>>[1]
type Rejects<T extends false> = T
export type CheckDefault = Rejects<
  (() => Effect.Effect<never, "rejected">) extends Handler<typeof started> ? true : false
>
export type CheckChanged = Rejects<(() => Effect.Effect<never, "other">) extends Handler<typeof changed> ? true : false>
// @ts-expect-error A grouped event preserves its required payload.
void events.emit(Hooks.Started, {})
// @ts-expect-error Symbol events have the same payload checks as literal strings.
void events.emit(Hooks.Changed, "wrong")
// @ts-expect-error Unknown event names are not added to the ambient map.
void events.emit("test/hooks/missing", {})
declare const wide: string
// @ts-expect-error A plain object cannot bypass the key check in define.
void Events.group({ Unchecked: { key: wide } })
// @ts-expect-error A widened string would introduce a string index signature.
void Events.define<number>()(wide)
declare const wideSymbol: symbol
// @ts-expect-error Bind the symbol to a const before defining an event.
void Events.define<number>()(wideSymbol)
