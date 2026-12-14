import { Effect, Scope } from "effect"
import type * as Events from "../../../engine/Events.ts"
import * as Instance from "../../../engine/Instance.ts"
import { mountNode } from "../../../engine/Instance/internal/use.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import * as Registry from "../../../engine/Registry.ts"
import { unwrapShadow } from "../contextShadow.ts"
import { asCordisFiber, type CordisFiber } from "../fiberControl.ts"
import { getFiberInjectMeta, resolveInject, setFiberInject } from "../fiberInject.ts"
import { attachCordisLifecycle, bindCordisStatus } from "../lifecycleEvents.ts"
import {
  type ComponentConfig,
  componentRuntimeParts,
  componentToGraph,
  type CordisComponent,
  injectNames,
  isCordisComponent,
  type PluginOptions,
  resolvePluginMountName
} from "../pluginEntry.ts"
import { withCheckContext } from "../traceable.ts"
import { isThenable, runImmediate } from "../utils.ts"
import { loaderMountSettings } from "./realm.ts"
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
  readonly size: number
  /** Move every fiber of `oldComponent` onto `newComponent`, keeping the fiber identity. */
  readonly replace: (oldComponent: CordisComponent, newComponent: CordisComponent) => Array<CordisFiber>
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

interface MutableNode {
  requirements: Array<Plugin.PluginService<any, any>>
  readonly provides: ReadonlyArray<Plugin.PluginService<any, any>>
  effect: Effect.Effect<unknown, unknown, any>
}

interface Membership {
  runtime: ComponentRuntime & { readonly fibers: Set<CordisFiber> }
}

interface LiveMount {
  readonly node: MutableNode
  readonly config: ComponentConfig
  readonly parent: Context
  readonly extraInject: Record<string, unknown> | undefined
  readonly membership: Membership
  pendingReplacement?: () => void
}

const liveByFiber = new WeakMap<Instance.Instance, LiveMount>()
const aliasesByRuntimes = new WeakMap<ComponentRuntimes, WeakMap<Function, CordisComponent>>()

// Keep the previous injection view through cleanup, even if several replacements coalesce.
const applyReplacement = (live: LiveMount, status: Instance.InstanceStatus) => {
  if (live.pendingReplacement === undefined || (status !== "Pending" && status !== "Failed")) return
  live.pendingReplacement()
  delete live.pendingReplacement
}

const invalidComponent = () => new TypeError("ctx.plugin expects a class, function, or { apply }")

export const createComponentRegistry = (
  { fiber, registry, events, getCtx, runtimes }: Options
): ComponentRegistry => {
  const aliases = aliasesByRuntimes.get(runtimes) ?? new WeakMap<Function, CordisComponent>()
  aliasesByRuntimes.set(runtimes, aliases)

  const forward = (component: CordisComponent): { readonly key: Function; readonly component: CordisComponent } => {
    let current = component
    const seen = new Set<Function>()
    while (true) {
      if (!isCordisComponent(current)) throw invalidComponent()
      const key = componentKey(current)
      const next = aliases.get(key)
      if (next === undefined) return { key, component: current }
      if (seen.has(key)) throw invalidComponent()
      seen.add(key)
      current = next
    }
  }

  const lookup = (component: CordisComponent): Function | undefined => {
    if (!isCordisComponent(component)) return undefined
    return forward(component).key
  }

  function plugin(
    this: Context | ComponentRegistry | void,
    component: CordisComponent,
    value?: unknown,
    name?: string | Function,
    options?: PluginOptions
  ) {
    if (!isCordisComponent(component)) throw invalidComponent()
    const target = forward(component).component
    const parent = this && "fiber" in this ? unwrapShadow(this) : getCtx()
    if (parent.activeScope?.state._tag === "Closed") throw new Error("cannot mount plugin on inactive context")
    const { graph, config } = componentToGraph(target, parent, value, injectNames(options?.inject))
    const node = graph.nodes[0]
    if (node === undefined) throw new Error("component did not produce a plugin node")
    const displayName = resolvePluginMountName(target, typeof name === "string" ? name : undefined)
    const callback = componentKey(target)
    const requirements = [...node.requirements]
    let consumerContext = parent
    const liveNode: MutableNode = { requirements, provides: node.provides, effect: node.effect }
    return Effect.runSync(
      mountNode(liveNode, {
        name: displayName ?? "anonymous#0",
        parent: fiber,
        holdRetry: true,
        settings: loaderMountSettings(parent.mountSettings, () => parent),
        events
      }, (instance) =>
        Effect.gen(function*() {
          const extraInject = options?.inject === undefined ? undefined : resolveInject(options.inject)
          setFiberInject(instance, resolveInject(extraInject, resolveInject(target.inject)), fiber)
          const handle = asCordisFiber(instance, registry, {
            config,
            context: parent,
            transformConfig: options?.transformConfig
          })
          consumerContext = parent.extend({ fiber: instance })
          Reflect.set(instance, "ctx", consumerContext)
          if (options?.entry !== undefined) {
            Object.defineProperty(instance, "entry", { value: options.entry(handle.instance) })
          }
          let runtime = runtimes.get(callback)
          if (runtime === undefined) {
            runtime = { name: displayName, callback, Config: target.Config, fibers: new Set() }
            runtimes.set(callback, runtime)
          }
          const membership: Membership = { runtime }
          Reflect.set(instance, "runtime", runtime)
          runtime.fibers.add(handle.instance)
          const live: LiveMount = { node: liveNode, config, parent, extraInject, membership }
          liveByFiber.set(instance, live)
          const stopReplacement = Instance.tapStatus(instance, (_, to) => applyReplacement(live, to))
          bindCordisStatus(instance, events)
          yield* Scope.addFinalizer(
            instance.scope,
            Effect.sync(() => {
              stopReplacement()
              const current = membership.runtime
              current.fibers.delete(handle.instance)
              liveByFiber.delete(instance)
              if (current.fibers.size === 0 && runtimes.get(current.callback) === current) {
                runtimes.delete(current.callback)
              }
            })
          )
          yield* Effect.forkIn(attachCordisLifecycle(instance, events), instance.scope, { startImmediately: true })
          const known = new Set(requirements.map((tag) => tag.pluginKey))
          for (const key of Object.keys(handle.instance.inject)) {
            if (!known.has(key)) requirements.push(Plugin.service(key)())
          }
          return handle.wrapped
        })).pipe(Effect.provideService(Registry.Registry, registry), withCheckContext(() => consumerContext))
    )
  }

  const announce = (moved: CordisFiber) => {
    const runs = Effect.runSync(
      (events.callbacks as (name: string, payload: unknown) => Effect.Effect<
        ReadonlyArray<(payload: unknown) => Effect.Effect<unknown>>
      >)("internal/replace", moved)
    )
    for (const run of runs) {
      const result = runImmediate(run(moved))
      if (isThenable(result)) {
        void Promise.resolve(result).catch((error) => getCtx().logger.error(error)).catch(() => undefined)
      }
    }
  }

  const replace = (oldComponent: CordisComponent, newComponent: CordisComponent): Array<CordisFiber> => {
    if (!isCordisComponent(oldComponent) || !isCordisComponent(newComponent)) throw invalidComponent()
    const source = forward(oldComponent)
    const newKey = componentKey(newComponent)
    const oldKey = source.key
    const previous = runtimes.get(oldKey)
    const fibers = previous === undefined ? [] : [...previous.fibers]

    // Component metadata can be implemented by throwing getters. Prepare every
    // mount before changing aliases, memberships or scheduling a restart.
    const target = fibers.length === 0 ? undefined : runtimes.get(newKey) ?? {
      name: resolvePluginMountName(newComponent),
      callback: newKey,
      Config: newComponent.Config,
      fibers: new Set<CordisFiber>()
    }
    const baseInject = target === undefined ? undefined : resolveInject(newComponent.inject)
    const plans = fibers.map((moved) => {
      const live = liveByFiber.get(moved)
      if (live === undefined) return { moved }
      const inject = resolveInject(live.extraInject, resolveInject(baseInject))
      const parts = componentRuntimeParts(newComponent, live.parent, live.config, Object.keys(inject))
      const apply = () => {
        const parent = getFiberInjectMeta(moved)?.parent
        if (parent !== undefined) setFiberInject(moved, inject, parent)
        live.node.requirements = parts.requirements
        live.node.effect = parts.effect
      }
      return { moved, live, apply }
    })

    aliases.delete(newKey)
    if (oldKey !== newKey) {
      runtimes.delete(oldKey)
      aliases.set(oldKey, newComponent)
    }
    if (target === undefined || previous === undefined) return fibers
    runtimes.set(newKey, target)
    for (const { moved, live, apply } of plans) {
      if (target !== previous) {
        previous.fibers.delete(moved)
        target.fibers.add(moved)
        if (live !== undefined) live.membership.runtime = target
      }
      Reflect.set(moved, "runtime", target)
      if (live !== undefined) {
        live.config.generation++
        live.pendingReplacement = apply
        applyReplacement(live, Effect.runSync(moved.status))
      }
    }
    for (const moved of fibers) void moved.restart().catch(() => undefined)
    for (const moved of fibers) announce(moved)
    return fibers
  }

  return {
    plugin,
    resolve: componentKey,
    get: (component) => {
      const key = lookup(component)
      return key === undefined ? undefined : runtimes.get(key)
    },
    has: (component) => {
      const key = lookup(component)
      return key !== undefined && runtimes.has(key)
    },
    delete: (component) => {
      const key = lookup(component)
      if (key === undefined) return
      const runtime = runtimes.get(key)
      if (runtime === undefined) return
      runtimes.delete(key)
      for (const mounted of runtime.fibers) {
        void mounted.dispose().catch(() => undefined)
      }
      return runtime
    },
    keys: () => runtimes.keys(),
    values: () => runtimes.values(),
    get size() {
      return runtimes.size
    },
    replace
  }
}
