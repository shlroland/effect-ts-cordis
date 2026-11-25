import { Effect, Exit, Option, Scope } from "effect"
import * as EngineContext from "../../engine/EngineContext.ts"
import type * as Events from "../../engine/Events.ts"
import * as Instance from "../../engine/Instance.ts"
import * as Plugin from "../../engine/Plugin.ts"
import * as Registry from "../../engine/Registry.ts"
import { ChildFailed, launch as appLaunch, type Launched } from "../../runtime/App.ts"
import { attachCordisLifecycle } from "./lifecycleEvents.ts"
import {
  componentToGraph,
  type CordisComponent,
  type CordisPluginClass,
  type CordisPluginFunction,
  type CordisPluginObject,
  isCordisComponent,
  isPluginGraph,
  resolvePluginMountName
} from "./pluginEntry.ts"
import { type EffectMeta, symbols } from "./service.ts"
import { getTraceable } from "./traceable.ts"
import {
  collectEffectResult,
  cordisArgs,
  type CordisDisposable,
  type CordisEffectResult,
  isCordisArgs,
  runDisposable,
  toEffect
} from "./utils.ts"

const RESERVED = new Set([
  "fiber",
  "registry",
  "events",
  "engineContext",
  "provide",
  "runWithProvideScope",
  "extend",
  "isolate",
  "intercept",
  "mixin",
  "effect",
  "plugin",
  "on",
  "emit",
  "serial",
  "bail",
  "parallel",
  "waterfall"
])

type MixinEntry = {
  readonly source: string | object
  readonly serviceKey: string
}

/** Top-level effect wrappers living on one Instance (Cordis fiber._disposables). */
const fiberEffectRoots = new WeakMap<Instance.Instance, Array<CordisDisposable>>()

const ensureFiberGetEffects = (fiber: Instance.Instance): Array<CordisDisposable> => {
  let roots = fiberEffectRoots.get(fiber)
  if (roots === undefined) {
    roots = []
    fiberEffectRoots.set(fiber, roots)
    Object.defineProperty(fiber, "getEffects", {
      configurable: true,
      value(): Array<EffectMeta> {
        const list = fiberEffectRoots.get(fiber) ?? []
        return list
          .map((dispose) => (dispose as any)[symbols.effect] as EffectMeta | undefined)
          .filter((meta): meta is EffectMeta => meta !== undefined)
      }
    })
  }
  return roots
}

export interface ExtendMeta {
  /** Cordis `extend({ fiber })` — child Instance for this derived Context. */
  readonly fiber?: Instance.Instance
  /** Override isolate/intercept snapshot (used by `isolate` / `intercept`). */
  readonly engineContext?: EngineContext.EngineContext
}

export interface Context {
  readonly fiber: Instance.Instance
  readonly registry: Registry.Registry
  readonly events: Events.Events
  readonly engineContext: EngineContext.EngineContext
  /**
   * Register a Cordis service on the bag + Registry.
   * Under {@link Context.runWithProvideScope}, also attaches an async Scope finalizer
   * so plugin unload clears bag + Registry. Returns a sync disposer for manual clear.
   */
  readonly provide: (name: string, value: unknown) => () => void
  /**
   * Temporarily bind {@link Context.provide} finalizers to `scope` (L1 plugin activeScope).
   * Used by class plugin construction so unload closes services with the plugin.
   */
  readonly runWithProvideScope: <A>(scope: Scope.Scope, fn: () => A) => A
  /**
   * Cordis `extend({ fiber })` — same Registry/Events, optional fiber / engineContext.
   * `ctx.on` listeners attach to a Scope forked from the new fiber.
   */
  readonly extend: (meta?: ExtendMeta) => Context
  /**
   * Cordis `isolate(name, label?)` — derive Context with a shadowed realm for `name`.
   * Omit `label` → fresh Symbol; pass `label` → share that implementation space.
   */
  readonly isolate: (name: string, label?: symbol) => Context
  /**
   * Cordis `intercept(name, config)` — append a plain config fragment for `name`.
   */
  readonly intercept: (name: string, config: EngineContext.InterceptFragment) => Context
  /**
   * Cordis `mixin(source, keys)` — project `ctx[source][key]` onto `ctx[key]`
   * (or renamed keys via a record). Registered as an effect; cleared on unload.
   */
  readonly mixin: (
    source: string | object,
    mixins: ReadonlyArray<string> | Readonly<Record<string, string>>
  ) => () => void | PromiseLike<void>
  /**
   * Cordis `fiber.effect`: run `execute` now; register disposer(s) on
   * `provideScope` (plugin activeScope) or `fiber.scope`.
   * Accepts disposer / `Promise` / sync·async generator yields.
   * Attaches `{ label, children }` for `fiber.getEffects()`.
   * Returns an idempotent disposer (manual clear or Scope close, whichever first).
   */
  readonly effect: (
    execute: () => CordisEffectResult,
    label?: string
  ) => () => void | PromiseLike<void>
  /**
   * Mount a native {@link Plugin.PluginGraph} or a Cordis component.
   * - `plugin(graph, name?)`
   * - `plugin(Class, config?, name?)` — `static inject` / `provide`
   * - `plugin(fn, config?, name?)` — `(ctx, config) => disposer?`
   * - `plugin({ apply }, config?, name?)` — object form
   * Components receive `parent.extend({ fiber: nodeInstance })` (childCtx).
   */
  readonly plugin: {
    (
      graph: Plugin.PluginGraph<any, any, any>,
      name?: string
    ): Promise<Instance.Instance>
    (
      plugin: CordisPluginClass,
      config?: unknown,
      name?: string
    ): Promise<Instance.Instance>
    (
      plugin: CordisPluginFunction,
      config?: unknown,
      name?: string
    ): Promise<Instance.Instance>
    (
      plugin: CordisPluginObject,
      config?: unknown,
      name?: string
    ): Promise<Instance.Instance>
  }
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

export interface AssembleOptions {
  readonly fiber: Instance.Instance
  readonly registry: Registry.Registry
  readonly events: Events.Events
  readonly engineContext: EngineContext.EngineContext
  /** Scope that owns `ctx.on` listener registrations. */
  readonly runtimeScope: Scope.Scope
  /**
   * Shared mixin table across `extend` / `isolate` / `intercept` derivatives
   * (Cordis reflect.props lives on the root).
   */
  readonly mixinProps?: Map<string, MixinEntry>
}

/**
 * Build a Cordis-shaped Context over an existing L1 runtime (S6.R0).
 * Does not create Registry / Events / root — use {@link from} or {@link make}.
 */
export const assemble = (options: AssembleOptions): Context => {
  const { fiber, registry, events, engineContext, runtimeScope } = options
  const services = new Map<string, unknown>()
  const tags = new Map<string, Plugin.PluginService<any>>()
  const mixinProps = options.mixinProps ?? new Map<string, MixinEntry>()
  const fiberEffects = ensureFiberGetEffects(fiber)
  /** When set (class plugin load), `provide` finalizers attach here instead of `fiber.scope`. */
  let provideScope: Scope.Scope | undefined
  // Assigned after Proxy creation; class plugins receive the Proxy as `ctx`.
  let ctx: Context

  const reassemble = (
    next: {
      readonly fiber?: Instance.Instance
      readonly engineContext?: EngineContext.EngineContext
    } = {}
  ): Context => {
    const nextFiber = next.fiber ?? fiber
    return assemble({
      fiber: nextFiber,
      registry,
      events,
      engineContext: next.engineContext ?? engineContext,
      runtimeScope: Effect.runSync(Scope.fork(nextFiber.scope)),
      mixinProps
    })
  }

  const mountGraph = (
    graph: Plugin.PluginGraph<any, any, any>,
    name?: string
  ): Promise<Instance.Instance> =>
    Effect.runPromise(
      Effect.gen(function*() {
        const mount = yield* Instance.use(graph, {
          name,
          parent: fiber,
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

  const self = {
    fiber,
    registry,
    events,
    engineContext,
    provide(name: string, value: unknown) {
      services.set(name, value)

      // Same Registry identity as Plugin.service(name) (S6.R1) — not a bridge-only key.
      let tag = tags.get(name)
      if (!tag) {
        tag = Plugin.service(name)
        tags.set(name, tag)
      }
      const realm = EngineContext.realmFor(engineContext, name)
      Effect.runSync(registry.provide(tag, value, realm))

      let disposed = false
      // Async-capable: Registry.unregister may await dependents (cannot runSync in Scope close).
      const disposeEffect = Effect.suspend(() => {
        if (disposed) {
          return Effect.void
        }
        disposed = true
        services.delete(name)
        return registry.unregister(tag!, realm)
      })

      // Only hook plugin activeScope here. Root-scoped Service attaches to fiber.scope itself —
      // bare provide must not finalizer-unregister on root dispose (dependents would deadlock).
      if (provideScope !== undefined) {
        Effect.runSync(Scope.addFinalizer(provideScope, disposeEffect))
      }

      return () => {
        Effect.runSync(disposeEffect)
      }
    },
    runWithProvideScope<A>(scope: Scope.Scope, fn: () => A): A {
      const prev = provideScope
      provideScope = scope
      try {
        return fn()
      } finally {
        provideScope = prev
      }
    },
    extend(meta: ExtendMeta = {}) {
      return reassemble(meta)
    },
    isolate(name: string, label?: symbol): Context {
      return reassemble({
        engineContext: EngineContext.isolate(engineContext, name, label)
      })
    },
    intercept(name: string, config: EngineContext.InterceptFragment): Context {
      return reassemble({
        engineContext: EngineContext.intercept(engineContext, name, config)
      })
    },
    mixin(
      source: string | object,
      mixins: ReadonlyArray<string> | Readonly<Record<string, string>>
    ): CordisDisposable {
      const entries: ReadonlyArray<readonly [string, string]> = Array.isArray(mixins)
        ? mixins.map((key) => [key, key] as const)
        : Object.entries(mixins)
      const label = typeof source === "string"
        ? `ctx.mixin(${JSON.stringify(source)})`
        : "ctx.mixin([object])"
      return self.effect(function*() {
        for (const [serviceKey, ctxKey] of entries) {
          if (mixinProps.has(ctxKey) || RESERVED.has(ctxKey)) {
            throw new Error(`property "${ctxKey}" is already declared`)
          }
          mixinProps.set(ctxKey, { source, serviceKey })
          yield () => {
            mixinProps.delete(ctxKey)
          }
        }
      }, label)
    },
    effect(execute: () => CordisEffectResult, label = "anonymous"): CordisDisposable {
      const status = Effect.runSync(fiber.status)
      if (status === "Disposed" || status === "Unloading") {
        throw new Error("cannot create effect on inactive context")
      }

      const meta: EffectMeta = { label, children: [] }
      const disposers: Array<CordisDisposable> = []
      let setup: Promise<void> | undefined
      try {
        const raw = execute()
        const collected = collectEffectResult(raw, (dispose) => {
          disposers.push(dispose)
          const childMeta = (dispose as any)[symbols.effect] as EffectMeta | undefined
          if (childMeta !== undefined) {
            meta.children.push(childMeta)
            const index = fiberEffects.indexOf(dispose)
            if (index >= 0) {
              fiberEffects.splice(index, 1)
            }
          }
        })
        if (collected !== undefined) {
          setup = Promise.resolve(collected)
          setup.catch(() => undefined)
        }
      } catch (error) {
        // Match Cordis: failed setup still tears down anything already collected.
        for (const dispose of disposers.splice(0).reverse()) {
          try {
            dispose()
          } catch {
            // ignore cleanup errors during failed setup
          }
        }
        throw error
      }

      let disposed = false
      let wrapper!: CordisDisposable
      const disposeEffect = Effect.suspend(() => {
        if (disposed) {
          return Effect.void
        }
        disposed = true
        const index = fiberEffects.indexOf(wrapper)
        if (index >= 0) {
          fiberEffects.splice(index, 1)
        }
        const wait = setup ?? Promise.resolve()
        return Effect.promise(async () => {
          await wait
          for (const dispose of disposers.splice(0).reverse()) {
            await Effect.runPromise(runDisposable(dispose))
          }
        })
      })

      // Plugin load → activeScope (provideScope); otherwise fiber.scope until dispose.
      const ownerScope = provideScope ?? fiber.scope
      Effect.runSync(Scope.addFinalizer(ownerScope, disposeEffect))

      wrapper = (() => Effect.runPromise(disposeEffect)) as CordisDisposable
      Object.defineProperty(wrapper, symbols.effect, {
        value: meta,
        configurable: true
      })
      fiberEffects.push(wrapper)
      return wrapper
    },
    plugin(
      entry: Plugin.PluginGraph<any, any, any> | CordisComponent,
      second?: unknown,
      third?: string
    ) {
      if (isPluginGraph(entry)) {
        const name = typeof second === "string" ? second : undefined
        return mountGraph(entry, name)
      }
      if (!isCordisComponent(entry)) {
        return Promise.reject(
          new Error("ctx.plugin expects a PluginGraph, class, function, or { apply }")
        )
      }
      const config = second
      const name = resolvePluginMountName(entry, third)
      return mountGraph(componentToGraph(entry, ctx, config), name)
    },
    on(name, listener, _options?) {
      const status = Effect.runSync(fiber.status)
      if (status === "Disposed") {
        throw new Error("cannot create effect on inactive context")
      }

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

  const resolveService = (prop: string): unknown => {
    if (services.has(prop)) {
      return getTraceable(ctx, services.get(prop))
    }
    // Native Plugin.effect provides land in Registry only — resolve same key (R1).
    const tag = Plugin.service(prop)
    const realm = EngineContext.realmFor(engineContext, prop)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm)))
    return Exit.isSuccess(exit) ? getTraceable(ctx, exit.value) : undefined
  }

  const resolveMixin = (prop: string): unknown => {
    const entry = mixinProps.get(prop)
    if (entry === undefined) {
      return undefined
    }
    const service = typeof entry.source === "string"
      ? resolveService(entry.source)
      : entry.source
    if (service == null) {
      return service
    }
    const value = Reflect.get(service as object, entry.serviceKey, service as object)
    return typeof value === "function" ? value.bind(service) : value
  }

  ctx = new Proxy(self, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop, receiver)
      }
      if (RESERVED.has(prop) || prop in target) {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }

      const error = new Error(`cannot get property "${prop}" without inject`)
      return self.waterfall(
        "internal/get",
        cordisArgs(ctx, prop, error),
        () => mixinProps.has(prop) ? resolveMixin(prop) : resolveService(prop)
      )
    },
    set(_target, prop, value) {
      if (typeof prop === "symbol") {
        return false
      }
      if (RESERVED.has(prop)) {
        return false
      }

      const error = new Error(`cannot set property "${prop}" without provide`)
      return self.waterfall(
        "internal/set",
        cordisArgs(ctx, prop, value, error),
        () => {
          const entry = mixinProps.get(prop)
          if (entry !== undefined) {
            const service = typeof entry.source === "string"
              ? resolveService(entry.source)
              : entry.source
            if (service == null) {
              return false
            }
            return Reflect.set(service as object, entry.serviceKey, value, service as object)
          }
          const tag = Plugin.service(prop)
          const realm = EngineContext.realmFor(engineContext, prop)
          const existing = Effect.runSync(Effect.exit(registry.get(tag, realm)))
          if (Exit.isSuccess(existing) || services.has(prop)) {
            services.delete(prop)
            Effect.runSync(registry.unregister(tag, realm))
          }
          self.provide(prop, value)
          return true
        }
      ) as boolean
    }
  }) as Context
  return ctx
}

/** Cordis duck-type: ensure the launch root is Active when exposing as `ctx.fiber`. */
const ensureRootActive = (fiber: Instance.Instance) =>
  Effect.gen(function*() {
    const status = yield* fiber.status
    if (status === "Pending") {
      yield* fiber.transition("Loading")
      yield* fiber.transition("Active")
    }
  })

/**
 * Attach a Cordis facade to an existing {@link Launched} runtime (S6.R0).
 * Shares registry / events / engineContext / root with `App.launch`.
 */
export const from = (launched: Launched): Effect.Effect<Context, never, Scope.Scope> =>
  Effect.gen(function*() {
    const runtimeScope = yield* Scope.Scope
    yield* ensureRootActive(launched.root).pipe(Effect.orDie)
    yield* Effect.forkChild(attachCordisLifecycle(launched.root, launched.events))
    return assemble({
      fiber: launched.root,
      registry: launched.registry,
      events: launched.events,
      engineContext: launched.engineContext,
      runtimeScope
    })
  })

/**
 * Bootstrap an empty L1 runtime via {@link appLaunch}, then {@link from}.
 * Prefer `App.launch(graph)` + `Context.from` when mounting a real plugin graph.
 */
export const make = Effect.gen(function*() {
  const launched = yield* appLaunch(Plugin.mergeAll(), { name: "root" })
  return yield* from(launched)
})
