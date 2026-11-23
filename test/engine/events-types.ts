/**
 * Compile-only Events map + error-channel checks.
 * Loaded by `tsc --noEmit`; not executed by bun test.
 */
import { Effect, type Option, type Scope } from "effect"
import * as Events from "../../src/engine/Events.ts"

/** Plugin/app extension — augment the defining module, not the barrel. */
declare module "../../src/engine/Events/EventMap.ts" {
  interface EventMap {
    readonly ready: { readonly ok: boolean }
    readonly tick: undefined
  }
}

interface LocalEvents {
  readonly local: string
}

type Boom = { readonly _tag: "Boom" }

// Ambient default: yield* / make() see merged EventMap, E = unknown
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

// Hub with shared E — on handlers must use that error channel
declare const strict: Events.Events<LocalEvents, Boom>
const _onStrict: Effect.Effect<void, never, Scope.Scope> = strict.on(
  "local",
  () => Effect.fail({ _tag: "Boom" as const })
)

// string failure is not assignable to Boom hub E
type BoomHandler = (payload: string) => Effect.Effect<unknown, Boom>
type StringFail = (payload: string) => Effect.Effect<unknown, string>
type StringOkForBoom = StringFail extends BoomHandler ? true : false
const _stringNotOk: false = false as StringOkForBoom
void _stringNotOk

// parallel / serial default to hub E; call-site AE narrows further
const _p0: Effect.Effect<void, Boom> = strict.parallel("local", "x")
const _p1: Effect.Effect<void, Boom> = strict.parallel<Boom>("local", "x")
const _s0: Effect.Effect<void, Boom> = strict.serial("local", "x")
const _s1: Effect.Effect<void, Boom> = strict.serial<Boom>("local", "x")
const _b0: Effect.Effect<Option.Option<unknown>, Boom> = strict.bail("local", "x")
const _b1: Effect.Effect<Option.Option<unknown>, Boom> = strict.bail<Boom>("local", "x")

// Local table via make / typed
declare const openService: Events.Events
const _madeLocal: Effect.Effect<Events.Events<LocalEvents, Boom>> = Events.make<LocalEvents, Boom>()
const _typedLocal: Events.Events<LocalEvents, Boom> = Events.typed<LocalEvents, Boom>(openService)
void _typedLocal.emit("local", "x")

// @ts-expect-error local table does not include ambient keys
void _typedLocal.emit("ready", { ok: true })

// Open escape hatch
declare const opened: Events.Events<Events.OpenEventsMap>
void opened.emit("anybody", { x: 1 })

const _madeOpen: Effect.Effect<Events.Events<Events.OpenEventsMap>> = Events.make<Events.OpenEventsMap>()

void _onAmbient
void _onStrict
void _p0
void _p1
void _s0
void _s1
void _b0
void _b1
void _madeLocal
void _madeOpen
