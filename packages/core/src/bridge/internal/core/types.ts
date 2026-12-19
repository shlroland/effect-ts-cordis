import type { Scope } from "effect"
import type * as Events from "../../../engine/Events.ts"
import type * as Instance from "../../../engine/Instance.ts"
import type * as KernelLogger from "../../../engine/Logger.ts"
import type * as MountSettings from "../../../engine/MountSettings.ts"
import type * as Registry from "../../../engine/Registry.ts"
import type { CordisFiber, CordisFiberHandle } from "../fiberControl.ts"
import type { CordisComponent, CordisInject, CordisPluginFunction, PluginOptions } from "../pluginEntry.ts"
import type { CordisEffectResult } from "../utils.ts"
import type { Logger } from "./logger.ts"
import type { ComponentRegistry, ComponentRuntimes } from "./plugin.ts"

export const contextRoot = Symbol.for("cordis.root")
export const contextIsolate = Symbol.for("cordis.isolate")
export const contextIntercept = Symbol.for("cordis.intercept")

export const RESERVED = new Set([
  "fiber",
  "registry",
  "serviceRegistry",
  "events",
  "mountSettings",
  "provide",
  "set",
  "activeScope",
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

/** Cordis `reflect.props` accessor — get/set hooks, removed with the registering effect. */
export type AccessorEntry = {
  readonly get: (this: Context, receiver: unknown, error: Error) => unknown
  readonly set?: (this: Context, value: unknown, receiver: unknown, error: Error) => boolean
}

type EventName = string | symbol
export type EventArguments<T extends ReadonlyArray<unknown> = Array<unknown>> =
  | [name: EventName, ...args: T]
  | [receiver: object, name: EventName, ...args: T]

type EventOptions = boolean | { readonly prepend?: boolean; readonly global?: boolean }

export interface ExtendMeta {
  /** Cordis `extend({ fiber })` — child Instance for this derived Context. */
  readonly fiber?: Instance.Instance
  readonly activeScope?: Scope.Scope
  /** Override isolate/intercept snapshot (used by `isolate` / `intercept`). */
  readonly mountSettings?: MountSettings.MountSettings
  /**
   * Cordis bag / shadow props (`tag`, `[symbols.shadow]`, …).
   * Own properties are copied onto an Object.create wrapper (prototype = use site).
   */
  readonly [key: string | symbol]: unknown
}

/** An own undefined value marks a named realm stored in MountSettings. */
export type IsolateRecord = Record<string, symbol | undefined>

export interface Context {
  readonly [contextRoot]: Context
  readonly [contextIsolate]: IsolateRecord
  readonly [contextIntercept]: Record<string, unknown>
  baseUrl: string | undefined
  logger: Logger
  readonly fiber: CordisFiber
  readonly registry: ComponentRegistry
  readonly reflect: {
    readonly props: Readonly<Record<string, { readonly type: "accessor" | "service" } | undefined>>
    readonly store: Partial<
      Record<symbol, { readonly ctx: Context; isolate: symbol; readonly name: string; readonly value: unknown }>
    >
    readonly provide: (name: string, value?: unknown, check?: () => boolean) => () => Promise<void>
    readonly notify: (names: ReadonlyArray<string>, filter?: (target: Context, name: string) => boolean) => void
  }
  readonly serviceRegistry: Registry.Registry
  readonly events: Events.Events & {
    readonly dispatch: (mode: string, args: EventArguments) => ReadonlyArray<(...args: Array<unknown>) => unknown>
  }
  readonly mountSettings: MountSettings.MountSettings
  /**
   * Register a service in the runtime Registry.
   * An active plugin Scope owns the registration and its cleanup.
   */
  readonly provide: (name: string, value?: unknown) => () => Promise<void>
  /**
   * Cordis `ctx.set(name, value)` — update an already-provided service slot
   * (Proxy assignment `ctx.foo = value` routes here). Throws without provide.
   */
  readonly set: (name: string, value: unknown) => void
  readonly activeScope: Scope.Scope | undefined
  /**
   * Cordis `extend({ fiber })` — same Registry/Events, optional fiber / mountSettings.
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
  readonly intercept: (name: string, config: MountSettings.InterceptFragment) => Context
  /**
   * Cordis `mixin(source, keys)` — project `ctx[source][key]` onto `ctx[key]`
   * (or renamed keys via a record). Registered as an effect; cleared on unload.
   */
  readonly mixin: (
    source: string | object,
    mixins: ReadonlyArray<string> | Readonly<Record<string, string>>
  ) => () => void | PromiseLike<void>
  /**
   * Cordis `ctx.accessor` — computed property. `get`/`set` receive the trace
   * receiver and the access error. Unload removes it.
   */
  readonly accessor: (name: string, options: AccessorEntry) => () => void | PromiseLike<void>
  /**
   * Cordis `fiber.effect`: run `execute` now; register disposer(s) on
   * `provideScope` (plugin activeScope) or `fiber.scope`.
   * Accepts disposer / `Promise` / sync·async generator yields.
   * Accepts the optional Cordis diagnostic label for source compatibility.
   * Returns an idempotent disposer (manual clear or Scope close, whichever first).
   */
  readonly effect: (
    execute: () => CordisEffectResult,
    label?: string
  ) => () => void | PromiseLike<void>
  readonly plugin: (
    plugin: CordisComponent,
    config?: unknown,
    name?: string | Function,
    options?: PluginOptions
  ) => CordisFiberHandle
  readonly use: Context["plugin"]
  readonly inject: (inject: CordisInject, callback: CordisPluginFunction) => CordisFiberHandle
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
   * Returns a disposer that unregisters the listener (child Scope close).
   */
  readonly on: (
    name: string | symbol,
    listener: (...args: Array<any>) => any,
    options?: EventOptions
  ) => () => void
  /** Cordis `ctx.once` — `on` then auto-dispose after the first invocation. */
  readonly once: (
    name: string | symbol,
    listener: (...args: Array<any>) => any,
    options?: EventOptions
  ) => () => void
  /** Cordis-shaped fire-and-forget emit (sync return; listeners not awaited). */
  readonly emit: (...args: EventArguments) => void
  /**
   * Cordis `serial`: await listeners in order; stop on first {@link Events.isBailed} value.
   * Implemented via L1 `bail` (not L1 `serial`, which runs every listener).
   */
  readonly serial: (...args: EventArguments) => Promise<any>
  /**
   * Cordis `bail`: sync short-circuit (same stop rule as serial).
   * Prefer sync listeners; async returns need `serial` instead.
   */
  readonly bail: (...args: EventArguments) => any
  /** Cordis `parallel`: wait for all listeners (Promise). L1 fail-fast, not allSettled. */
  readonly parallel: (...args: EventArguments) => Promise<void>
  /**
   * Cordis `waterfall`: listeners wrap `inner`.
   * `next` returns the downstream value or a Promise.
   */
  readonly waterfall: (...args: EventArguments<[...args: Array<unknown>, inner: () => unknown]>) => any
}

export interface AssembleOptions {
  readonly fiber: Instance.Instance
  readonly registry: Registry.Registry
  readonly events: Events.Events
  readonly logger: KernelLogger.Logger
  readonly mountSettings: MountSettings.MountSettings
  /** Scope that owns `ctx.on` listener registrations. */
  readonly runtimes?: ComponentRuntimes
  readonly runtimeScope: Scope.Scope
  readonly activeScope?: Scope.Scope | undefined
  readonly parentContext?: Context
  /**
   * Shared mixin table across `extend` / `isolate` / `intercept` derivatives
   * (Cordis reflect.props lives on the root).
   */
  readonly mixinProps?: Map<string, MixinEntry>
  /** Shared with derivatives. Cordis `reflect.props` accessors live on the root. */
  readonly accessorProps?: Map<string, AccessorEntry>
  /** Service names declared by `provide`, including ones later withdrawn. */
  readonly declaredServices?: Set<string>
  /** Cordis `[symbols.isolate]` prototype child for this context. */
  readonly isolateRecord?: IsolateRecord
}
