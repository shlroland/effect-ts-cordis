import { Effect, Scope } from "effect"
import type * as Instance from "../../../engine/Instance.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import { launch as appLaunch, type Launched } from "../../../runtime/App.ts"
import { markRootFiber } from "../fiberInject.ts"
import { attachCordisLifecycle, bindCordisStatus } from "../lifecycleEvents.ts"
import { assemble } from "./assemble.ts"
import type { Context } from "./types.ts"

/** Cordis duck-type: ensure the launch root is Active when exposing as `ctx.fiber`. */
const ensureRootActive = (fiber: Instance.Instance) =>
  Effect.gen(function*() {
    const status = yield* fiber.status
    if (status === "Pending") {
      yield* fiber.transition("Loading")
      yield* fiber.transition("Active")
    }
  })

const facades = new WeakMap<Launched, Context>()

/**
 * Attach a Cordis facade to an existing {@link Launched} runtime (S6.R0).
 * Shares registry / events / mountSettings / root with `App.launch`.
 */
export const from = (launched: Launched): Effect.Effect<Context, never, Scope.Scope> =>
  Effect.gen(function*() {
    const runtimeScope = yield* Scope.Scope
    yield* ensureRootActive(launched.root).pipe(Effect.orDie)
    const existing = facades.get(launched)
    if (existing !== undefined) return existing
    markRootFiber(launched.root)
    bindCordisStatus(launched.root, launched.events)
    const ctx = assemble({
      fiber: launched.root,
      registry: launched.registry,
      events: launched.events,
      logger: launched.logger,
      mountSettings: launched.mountSettings,
      runtimeScope
    })
    Reflect.set(launched.root, "ctx", ctx)
    facades.set(launched, ctx)
    yield* attachCordisLifecycle(launched.root, launched.events).pipe(
      Effect.forkIn(launched.root.scope)
    )
    return ctx
  })

/**
 * Bootstrap an empty L1 runtime via {@link appLaunch}, then {@link from}.
 * Prefer `App.launch(graph)` + `Context.from` when mounting a real plugin graph.
 */
export const make = Effect.gen(function*() {
  const launched = yield* appLaunch(Plugin.mergeAll(), { name: "root" })
  return yield* from(launched)
})

/** Cordis `Context.is` — duck-type assembled Context (no class hierarchy). */
export const is = (value: unknown): value is Context =>
  typeof value === "object"
  && value !== null
  && "fiber" in value
  && "registry" in value
  && "provide" in value
  && "effect" in value
