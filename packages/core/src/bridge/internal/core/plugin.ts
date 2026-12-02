import { Effect, Scope } from "effect"
import type * as Events from "../../../engine/Events.ts"
import type * as Instance from "../../../engine/Instance.ts"
import { setHoldRetry } from "../../../engine/Instance/internal/lifecycle.ts"
import { mountNode } from "../../../engine/Instance/internal/use.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import * as Registry from "../../../engine/Registry.ts"
import { unwrapShadow } from "../contextShadow.ts"
import { asCordisFiber, type CordisFiber } from "../fiberControl.ts"
import { resolveInject, setFiberInject } from "../fiberInject.ts"
import { attachCordisLifecycle } from "../lifecycleEvents.ts"
import {
  componentToGraph,
  type CordisComponent,
  injectNames,
  isCordisComponent,
  type PluginOptions,
  resolvePluginMountName
} from "../pluginEntry.ts"
import { loaderContext } from "./realm.ts"
import type { Context } from "./types.ts"

export interface ComponentRuntime {
  readonly name: string | undefined
  readonly callback: Function
  readonly Config: unknown
  readonly fibers: ReadonlySet<CordisFiber>
}

export interface ComponentRegistry {
  readonly plugin: Context["plugin"]
  readonly resolve: (plugin: CordisComponent) => Function
  readonly get: (plugin: CordisComponent) => ComponentRuntime | undefined
  readonly has: (plugin: CordisComponent) => boolean
  readonly delete: (plugin: CordisComponent) => ComponentRuntime | undefined
  readonly keys: () => IterableIterator<Function>
  readonly values: () => IterableIterator<ComponentRuntime>
}

export const componentKey = (plugin: CordisComponent): Function => typeof plugin === "function" ? plugin : plugin.apply

export type ComponentRuntimes = Map<
  Function,
  ComponentRuntime & { readonly fibers: Set<CordisFiber> }
>

interface Options {
  readonly fiber: Instance.Instance
  readonly registry: Registry.Registry
  readonly events: Events.Events
  readonly getCtx: () => Context
  readonly runtimes: ComponentRuntimes
}

export const createComponentRegistry = (
  { fiber, registry, events, getCtx, runtimes }: Options
): ComponentRegistry => {
  function plugin(
    this: Context | ComponentRegistry | void,
    component: CordisComponent,
    value?: unknown,
    name?: string | Function,
    options?: PluginOptions
  ) {
    if (!isCordisComponent(component)) {
      throw new TypeError("ctx.plugin expects a class, function, or { apply }")
    }
    const parent = this && "fiber" in this ? unwrapShadow(this) : getCtx()
    const { graph, config } = componentToGraph(component, parent, value, injectNames(options?.inject))
    const node = graph.nodes[0]
    if (node === undefined) throw new Error("component did not produce a plugin node")
    const displayName = resolvePluginMountName(component, typeof name === "string" ? name : undefined)
    const callback = componentKey(component)
    const requirements = [...node.requirements]
    return Effect.runSync(
      mountNode({ ...node, requirements }, {
        name: displayName ?? "anonymous#0",
        parent: fiber,
        context: loaderContext(parent.engineContext, () => parent),
        events
      }, (instance) =>
        Effect.gen(function*() {
          setFiberInject(instance, resolveInject(options?.inject, resolveInject(component.inject)), fiber)
          setHoldRetry(instance, true)
          const handle = asCordisFiber(instance, registry, { config, context: parent })
          Reflect.set(instance, "ctx", parent.extend({ fiber: instance }))
          let runtime = runtimes.get(callback)
          if (runtime === undefined) {
            runtime = { name: displayName, callback, Config: component.Config, fibers: new Set() }
            runtimes.set(callback, runtime)
          }
          const { fibers } = runtime
          Reflect.set(instance, "runtime", runtime)
          fibers.add(handle.instance)
          yield* Scope.addFinalizer(
            instance.scope,
            Effect.sync(() => {
              fibers.delete(handle.instance)
              if (runtimes.get(callback)?.fibers === fibers && fibers.size === 0) runtimes.delete(callback)
            })
          )
          yield* Effect.forkIn(attachCordisLifecycle(instance, events), instance.scope, { startImmediately: true })
          const known = new Set(requirements.map((tag) => tag.pluginKey))
          for (const key of Object.keys(handle.instance.inject)) {
            if (!known.has(key)) requirements.push(Plugin.service(key))
          }
          return handle.wrapped
        })).pipe(Effect.provideService(Registry.Registry, registry))
    )
  }

  return {
    plugin,
    resolve: componentKey,
    get: (component) => runtimes.get(componentKey(component)),
    has: (component) => runtimes.has(componentKey(component)),
    delete: (component) => {
      const callback = componentKey(component)
      const runtime = runtimes.get(callback)
      if (runtime === undefined) return
      runtimes.delete(callback)
      for (const fiber of runtime.fibers) {
        void fiber.dispose().catch(() => undefined)
      }
      return runtime
    },
    keys: () => runtimes.keys(),
    values: () => runtimes.values()
  }
}
