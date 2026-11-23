/**
 * Compile-only Events map checks (ambient EventMap + local maps).
 * Loaded by `tsc --noEmit`; not executed by bun test.
 */
import { Effect, type Scope } from "effect"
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

// Local table via make / typed (does not replace ambient)
declare const openService: Events.Events
const _madeLocal: Effect.Effect<Events.Events<LocalEvents>> = Events.make<LocalEvents>()
const _typedLocal: Events.Events<LocalEvents> = Events.typed<LocalEvents>(openService)
void _typedLocal.emit("local", "x")

// @ts-expect-error local table does not include ambient keys
void _typedLocal.emit("ready", { ok: true })

// Open escape hatch
declare const opened: Events.Events<Events.OpenEventsMap>
void opened.emit("anybody", { x: 1 })

const _madeOpen: Effect.Effect<Events.Events<Events.OpenEventsMap>> = Events.make<Events.OpenEventsMap>()

void _onAmbient
void _madeLocal
void _madeOpen
