/**
 * Compile-only Events map checks.
 * Loaded by `tsc --noEmit`; not executed by bun test.
 */
import { Effect, type Scope } from "effect"
import * as Events from "../../src/engine/Events.ts"

interface AppEvents {
  readonly ready: { readonly ok: boolean }
  readonly tick: undefined
}

declare const open: Events.Events
declare const app: Events.Events<AppEvents>

// make / typed preserve the map
const _made: Effect.Effect<Events.Events<AppEvents>> = Events.make<AppEvents>()
const _typed: Events.Events<AppEvents> = Events.typed<AppEvents>(open)

// Valid emits
void app.emit("ready", { ok: true })
void app.emit("tick", undefined)

// Valid on
const _on: Effect.Effect<void, never, Scope.Scope> = app.on(
  "ready",
  (payload) => {
    payload.ok satisfies boolean
    return Effect.void
  }
)

// @ts-expect-error unknown event name
void app.emit("nobody", 1)

// @ts-expect-error wrong payload shape
void app.emit("ready", { ok: "no" })

// @ts-expect-error missing payload fields
void app.emit("ready", {})

// Open map still accepts arbitrary string keys
void open.emit("anybody", { x: 1 })

void _made
void _typed
void _on
