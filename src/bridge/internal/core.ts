import { Context as EffectContext, Effect, Exit, Option, Scope } from "effect"
import * as EngineContext from "../../engine/EngineContext.ts"
import * as Events from "../../engine/Events.ts"
import * as Instance from "../../engine/Instance.ts"
import type * as Plugin from "../../engine/Plugin.ts"
import * as Registry from "../../engine/Registry.ts"
import { ChildFailed } from "../../runtime/App.ts"
import { attachCordisLifecycle } from "./lifecycleEvents.ts"
import { cordisArgs, isCordisArgs, toEffect } from "./utils.ts"

const RESERVED = new Set([
  "fiber",
  "registry",
  "events",
  "engineContext",
  "provide",
  "plugin",
  "on",
  "emit",
  "serial",
  "bail",
  "parallel",
  "waterfall"
])

export interface Context {
  readonly fiber: Instance.Instance
  readonly registry: Registry.Registry
  readonly events: Events.Events
  readonly engineContext: EngineContext.EngineContext
  readonly provide: (name: string, value: unknown) => () => void
  readonly plugin: (
    graph: Plugin.PluginGraph<any, any, any>,
    name?: string
  ) => Promise<Instance.Instance>
  /**
   * Cordis-shaped listener registration.
   * Second arg `next` is only supplied under {@link Context.waterfall}; omit it to veto.
   * `options` / `prepend` are accepted for duck-typing; prepend is not wired yet.
   * Returns a disposer that unregisters the listener (child Scope close).
   */
  readonly on: (
    name: string,
    listener: (...args: Array<any>) => any,
    options?: boolean | { readonly prepend?: boolean }
  ) => () => void
  /** Cordis-shaped fire-and-forget emit (sync return; listeners not awaited). */
  readonly emit: (name: string, ...args: Array<any>) => void
  /**
   * Cordis `serial`: await listeners in order; stop on first {@link Events.isBailed} value.
   * Implemented via L1 `bail` (not L1 `serial`, which runs every listener).
   */
  readonly serial: (name: string, payload: any) => Promise<any>
  /**
   * Cordis `bail`: sync short-circuit (same stop rule as serial).
   * Prefer sync listeners; async returns need `serial` instead.
   */
  readonly bail: (name: string, payload: any) => any
  /** Cordis `parallel`: wait for all listeners (Promise). L1 fail-fast, not allSettled. */
  readonly parallel: (name: string, payload: any) => Promise<void>
  /**
   * Cordis `waterfall`: sync onion around `inner`.
   * Listeners receive sync `next`; return value is the outermost listener's return.
   */
  readonly waterfall: (name: string, payload: any, inner: () => any) => any
}

export const make = Effect.gen(function*() {
  const runtimeScope = yield* Scope.Scope
  const registry = yield* Registry.make
  const events = yield* Events.make()
  const engineContext = EngineContext.make()

  const services = new Map<string, unknown>()

  const fiber = yield* Instance.make({ name: "root" })
  yield* Effect.forkChild(attachCordisLifecycle(fiber, events))
  yield* fiber.transition("Loading")
  yield* fiber.transition("Active")
  yield* Effect.addFinalizer(() => Instance.dispose(fiber))

  const tags = new Map<string, EffectContext.Key<any, any>>()

  const self = {
    fiber,
    registry,
    events,
    engineContext,
    provide(name: string, value: unknown) {
      services.set(name, value)

      let tag = tags.get(name)
      if (!tag) {
        tag = EffectContext.Service(`effect-ts-cordis/bridge/${name}`)

        tags.set(name, tag)
      }
      const realm = EngineContext.realmFor(engineContext, name)
      Effect.runSync(registry.provide(tag, value, realm))

      return () => {
        services.delete(name)
        Effect.runSync(registry.unregister(tag!, realm))
      }
    },
    plugin(graph, name) {
      return Effect.runPromise(
        Effect.gen(function*() {
          const mount = yield* Instance.use(graph, {
            name,
            parent: fiber, // ctx.fiber
            context: engineContext,
            events
          })
          yield* Effect.forkChild(attachCordisLifecycle(mount, events))
          const children = yield* mount.children
          for (const child of children) {
            yield* Effect.forkChild(attachCordisLifecycle(child, events))
            while ((yield* child.status) !== "Active") {
              if ((yield* child.status) === "Failed") {
                return yield* Effect.fail(
                  new ChildFailed({ name: child.name, status: yield* child.status })
                )
              }
              yield* Effect.sleep("5 millis")
            }
          }
          return mount
        }).pipe(
          Effect.provideService(Registry.Registry, registry)
        )
      )
    },
    on(name, listener, _options?) {
      const status = Effect.runSync(fiber.status)
      if (status === "Disposed") {
        throw new Error("cannot create effect on inactive context")
      }

      // Hang listeners on the Context runtime Scope (not fiber.scope) so
      // fiber dispose can still emit internal/* before the ctx Scope closes.
      const listenerScope = Effect.runSync(Scope.fork(runtimeScope))
      Effect.runSync(
        events.on(name as any, (payload, next) => {
          const syncNext = next ? () => Effect.runSync(next()) : undefined
          if (isCordisArgs(payload)) {
            return toEffect(
              syncNext !== undefined
                ? listener(...payload.args, syncNext)
                : listener(...payload.args)
            )
          }
          return toEffect(
            syncNext !== undefined ? listener(payload, syncNext) : listener(payload)
          )
        }).pipe(
          Effect.provideService(Scope.Scope, listenerScope)
        )
      )

      return () => {
        Effect.runSync(Scope.close(listenerScope, Exit.void))
      }
    },
    emit(name, ...args) {
      const payload = args.length === 1 ? args[0] : cordisArgs(...args)
      Effect.runFork(events.emit(name as any, payload))
    },
    serial(name, payload) {
      return Effect.runPromise(
        events.bail(name as any, payload).pipe(
          Effect.map((bailed) => Option.getOrUndefined(bailed))
        )
      )
    },
    bail(name, payload) {
      return Effect.runSync(
        events.bail(name as any, payload).pipe(
          Effect.map((bailed) => Option.getOrUndefined(bailed))
        )
      )
    },
    parallel(name, payload) {
      return Effect.runPromise(events.parallel(name as any, payload))
    },
    waterfall(name, payload, inner) {
      return Effect.runSync(
        events.waterfall(name as any, payload, () => toEffect(inner()))
      )
    }
  } satisfies Context

  return new Proxy(self, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop, receiver)
      }
      if (RESERVED.has(prop) || prop in target) {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }

      return services.get(prop)
    }
  }) as Context
})
