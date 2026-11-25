import type { Scope } from "effect"
import type * as EngineContext from "../../../engine/EngineContext.ts"
import type * as Events from "../../../engine/Events.ts"
import type * as Instance from "../../../engine/Instance.ts"
import type * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
import type { CordisInject, CordisPluginClass, CordisPluginFunction, CordisPluginObject } from "../pluginEntry.ts"
import type { CordisEffectResult } from "../utils.ts"

export const RESERVED = new Set([
  "fiber",
  "registry",
  "events",
  "engineContext",
  "provide",
  "set",
  "runWithProvideScope",
  "extend",
  "isolate",
  "intercept",
  "mixin",
  "effect",
  "plugin",
  "use",
  "inject",
  "get",
  "on",
  "emit",
  "serial",
  "bail",
  "parallel",
  "waterfall"
])

export type MixinEntry = {
  readonly source: string | object
  readonly serviceKey: string
  /** Cordis mixin inject gate — `bar` for `session.bar` / `ctx.mixin('bar', …)`. */
  readonly injectGate: string
}

export interface ExtendMeta {
  /** Cordis `extend({ fiber })` — child Instance for this derived Context. */
  readonly fiber?: Instance.Instance
  /** Override isolate/intercept snapshot (used by `isolate` / `intercept`). */
  readonly engineContext?: EngineContext.EngineContext
  /**
   * Cordis bag / shadow props (`tag`, `[symbols.shadow]`, …).
   * Own properties are copied onto an Object.create wrapper (prototype = use site).
   */
  readonly [key: string | symbol]: unknown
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
  readonly provide: (name: string, value?: unknown) => () => void
  /**
   * Cordis `ctx.set(name, value)` — update an already-provided service slot
   * (Proxy assignment `ctx.foo = value` routes here). Throws without provide.
   */
  readonly set: (name: string, value: unknown) => void
  /**
   * Temporarily bind {@link Context.provide} finalizers to `scope` (L1 plugin activeScope).
   * Used by class plugin construction so unload closes services with the plugin.
   */
  readonly runWithProvideScope: <A>(scope: Scope.Scope, fn: () => A) => A
  /** Active {@link runWithProvideScope} target, if any (plugin `activeScope`). */
  readonly getProvideScope: () => Scope.Scope | undefined
  /**
   * Cordis `extend({ fiber })` — same Registry/Events, optional fiber / engineContext.
   * `ctx.on` listeners attach to a Scope forked from the new fiber.
   */
  readonly extend: (meta?: ExtendMeta) => Context
  /**
   * Cordis `isolate(name, label?)` — derive Context with a shadowed realm for `name`.
   * Omit `label` → fresh Symbol; pass `label` → share that implementation space.
   */
  readonly isolate: (name: string, label?: string | symbol) => Context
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
  /** Cordis `ctx.use` — alias of {@link Context.plugin}. */
  readonly use: Context["plugin"]
  /**
   * Cordis `ctx.inject(deps, callback)` — mount `{ inject, apply: callback }` and
   * wait until deps are ready (or stay Pending when missing).
   */
  readonly inject: (
    inject: CordisInject,
    callback: CordisPluginFunction
  ) => Promise<Instance.Instance>
  /**
   * Cordis `ctx.get(name)` — Registry lookup in this context's realm (bypasses
   * inject admission; still realm-scoped).
   */
  readonly get: (name: string) => unknown
  /**
   * Cordis `reflect.props[name]` presence — Registry slot **or** mixin projection
   * (used by associate tracker for `session.answer` → `ctx['session.answer']`).
   */
  readonly hasProvided: (name: string) => boolean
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
  /** Cordis `ctx.once` — `on` then auto-dispose after the first invocation. */
  readonly once: (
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
