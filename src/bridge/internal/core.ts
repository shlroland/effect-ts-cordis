import { Context as EffectContext, Effect } from "effect"
import * as EngineContext from "../../engine/EngineContext.ts"
import * as Events from "../../engine/Events.ts"
import * as Instance from "../../engine/Instance.ts"
import type * as Plugin from "../../engine/Plugin.ts"
import * as Registry from "../../engine/Registry.ts"
import { ChildFailed } from "../../runtime/App.ts"

const RESERVED = new Set([
  "fiber",
  "registry",
  "events",
  "engineContext",
  "provide",
  "plugin"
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
}

export const make = Effect.gen(function*() {
  const registry = yield* Registry.make
  const events = yield* Events.make()
  const engineContext = EngineContext.make()

  const services = new Map<string, unknown>()

  const fiber = yield* Instance.make({ name: "root" })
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
          const children = yield* mount.children
          for (const child of children) {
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
  })
})
