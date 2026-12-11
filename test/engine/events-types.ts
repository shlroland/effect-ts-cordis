/**
 * Compile-only Events map + per-event error checks (scheme B).
 * Loaded by `tsc --noEmit`; not executed by bun test.
 */
import { Effect, type Option, type Scope } from "effect"
import * as Events from "../../packages/core/src/engine/Events.ts"

/** Plugin/app extension — augment the defining module, not the barrel. */
declare module "../../packages/core/src/engine/Events/EventMap.ts" {
  interface EventMap {
    readonly ready: {
      readonly payload: { readonly ok: boolean }
      readonly error: never
    }
    readonly tick: {
      readonly payload: undefined
      readonly error: unknown
    }
  }
}

type Boom = { readonly _tag: "Boom" }

interface LocalEvents {
  readonly local: {
    readonly payload: string
    readonly error: Boom
  }
}

// Ambient default: yield* / make() see merged EventMap
declare const ambient: Events.Events
void ambient.emit("ready", { ok: true })
void ambient.emit("tick", undefined)

const _onAmbient: Effect.Effect<void, never, Scope.Scope> = ambient.on(
  "ready",
  (payload) => {
    payload.ok satisfies boolean
    return Effect.void
  }
)

// @ts-expect-error unknown event name on ambient map
void ambient.emit("nobody", 1)

// @ts-expect-error wrong payload shape
void ambient.emit("ready", { ok: "no" })

// Per-event error: ready declares error: never
type ReadyHandler = (
  payload: Events.EventPayload<Events.EventMap, "ready">
) => Effect.Effect<unknown, Events.EventError<Events.EventMap, "ready">>
type ReadyFailString = (payload: { ok: boolean }) => Effect.Effect<unknown, string>
type ReadyStringOk = ReadyFailString extends ReadyHandler ? true : false
const _readyNever: false = false as ReadyStringOk
void _readyNever

// Local table with Boom error
declare const strict: Events.Events<LocalEvents>
const _onStrict: Effect.Effect<void, never, Scope.Scope> = strict.on(
  "local",
  () => Effect.fail({ _tag: "Boom" as const })
)

type BoomHandler = (
  payload: string
) => Effect.Effect<unknown, Events.EventError<LocalEvents, "local">>
type StringFail = (payload: string) => Effect.Effect<unknown, string>
type StringOkForBoom = StringFail extends BoomHandler ? true : false
const _stringNotOk: false = false as StringOkForBoom
void _stringNotOk

// Dispatch errors come from the event map.
const _p0: Effect.Effect<void, Boom> = strict.parallel("local", "x")
const _s0: Effect.Effect<void, Boom> = strict.serial("local", "x")
const _b0: Effect.Effect<Option.Option<unknown>, Boom> = strict.bail("local", "x")
// @ts-expect-error a caller cannot erase a listener's error
void strict.parallel<"local", never>("local", "x")
// @ts-expect-error a listener can return a value unrelated to the inner result
const _w0: Effect.Effect<number, Boom> = strict.waterfall("local", "x", () => Effect.succeed(42))

declare const openService: Events.Events
const _madeLocal: Effect.Effect<Events.Events<LocalEvents>> = Events.make<LocalEvents>()
const _typedLocal: Events.Events<LocalEvents> = Events.typed<LocalEvents>(openService)
void _typedLocal.emit("local", "x")

const _asLocal: Effect.Effect<Events.Events<LocalEvents>, never, Events.Events> = Events
  .as<LocalEvents>()

// @ts-expect-error local table does not include ambient keys
void _typedLocal.emit("ready", { ok: true })

// Open escape hatch
declare const opened: Events.Events<Events.OpenEventsMap>
void opened.emit("anybody", { x: 1 })

const _madeOpen: Effect.Effect<Events.Events<Events.OpenEventsMap>> = Events.make<
  Events.OpenEventsMap
>()

type _Payload = Events.EventPayload<LocalEvents, "local">
type _Error = Events.EventError<LocalEvents, "local">
const _payloadCheck: _Payload = "x"
const _errorCheck: _Error = { _tag: "Boom" }

void _onAmbient
void _onStrict
void _p0
void _s0
void _b0
void _w0
void _madeLocal
void _asLocal
void _madeOpen
void _payloadCheck
void _errorCheck
