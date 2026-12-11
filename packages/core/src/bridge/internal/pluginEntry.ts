import { Effect, Predicate, Schema, Scope } from "effect"
import * as Instance from "../../engine/Instance.ts"
import * as Plugin from "../../engine/Plugin.ts"
import type { Context } from "./core/types.ts"
import type { CordisEntry, CordisFiber } from "./fiberControl.ts"
import { symbols } from "./service.ts"
import { type CordisEffectResult, isThenable } from "./utils.ts"

export class PluginEntryFailed extends Schema.TaggedError<PluginEntryFailed>()("PluginEntryFailed", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

const pluginEntryFailed = (error: unknown): PluginEntryFailed =>
  new PluginEntryFailed({
    message: error instanceof Error ? error.message : String(error),
    cause: error
  })

export type CordisInject = ReadonlyArray<string> | Record<string, unknown>

export interface CordisPluginBase {
  readonly inject?: CordisInject
  readonly Config?: unknown
  readonly provide?: string | ReadonlyArray<string>
  readonly name?: string
}

export type CordisPluginClass = CordisPluginBase & {
  new(ctx: Context, config?: any): any
}

/** Cordis function component: `(ctx, config?) => effect?`. */
export type CordisPluginFunction = CordisPluginBase & {
  (ctx: Context, config?: any): any
}

/** Cordis object component: `{ apply(ctx, config?) }`. */
export type CordisPluginObject = CordisPluginBase & {
  readonly apply: (ctx: Context, config?: any) => any
}

export type CordisComponent = CordisPluginClass | CordisPluginFunction | CordisPluginObject

export const isCordisPluginClass = (value: unknown): value is CordisPluginClass =>
  Predicate.isFunction(value)
  && Predicate.isNotNullish(value.prototype)
  && Object.is(value.prototype.constructor, value)

export const isCordisPluginObject = (value: unknown): value is CordisPluginObject =>
  Predicate.isObject(value)
  && Predicate.isNotNullish(value)
  && !Predicate.isFunction(value)
  && Predicate.isFunction((value as { readonly apply?: unknown }).apply)

/** Arrow / unbound function plugin (not a constructable class). */
export const isCordisPluginFunction = (value: unknown): value is CordisPluginFunction =>
  Predicate.isFunction(value) && !isCordisPluginClass(value)

export const isCordisComponent = (value: unknown): value is CordisComponent =>
  isCordisPluginObject(value) || isCordisPluginClass(value) || isCordisPluginFunction(value)

export const injectNames = (inject: CordisInject | undefined): ReadonlyArray<string> => {
  if (inject === undefined) {
    return []
  }
  if (Array.isArray(inject)) {
    return inject
  }
  return Object.keys(inject)
}

/**
 * Options `ctx.plugin` takes beyond the component and its config. `inject` is declared outside the component, as a
 * DSH entry's `inject` is. It adds requirements, and its entries override the component's own `inject` the way DSH's
 * `Inject.resolve` does: a record value replaces the component's config for that name, and an array name clears it.
 */
export interface PluginOptions {
  readonly inject?: CordisInject
  /** Bind profile entry identity before the fiber's first lifecycle event. */
  readonly entry?: (fiber: CordisFiber) => CordisEntry
  /** Resolve loader-owned configuration with the component context before applying its schema. */
  readonly transformConfig?: (ctx: Context, value: unknown) => unknown
}

export const componentInject = (component: CordisComponent): ReadonlyArray<string> =>
  injectNames((component as CordisPluginBase).inject)

const displayName = (component: CordisComponent): string | undefined => {
  const base = component as CordisPluginBase
  if (isCordisPluginObject(component)) {
    if (Predicate.isString(base.name) && base.name.length > 0 && base.name !== "apply") {
      return base.name
    }
    return undefined
  }
  if (Predicate.isString(base.name) && base.name.length > 0 && base.name !== "Function") {
    return base.name
  }
  const provide = base.provide
  if (Predicate.isString(provide)) {
    return provide
  }
  if (Array.isArray(provide) && Predicate.isString(provide[0])) {
    return provide[0]
  }
  return undefined
}

const componentBody = (component: CordisComponent) => {
  if (isCordisPluginClass(component)) {
    return (ctx: Context, config: unknown): unknown => {
      const plugin = new component(ctx, config)
      const hooks = plugin?.[symbols.initHooks] as Array<() => void> | undefined
      if (Array.isArray(hooks)) {
        for (const hook of hooks) hook()
      }
      const init = plugin?.[symbols.init]
      return Predicate.isFunction(init) ? init.call(plugin) : undefined
    }
  }
  return typeof component === "function"
    ? (ctx: Context, config: unknown): unknown => component(ctx, config)
    : (ctx: Context, config: unknown): unknown => component.apply(ctx, config)
}

export type ComponentConfig = { value: unknown; effective?: unknown }

/** Effect and service names for one component, reading `config` in place so a replacement keeps the fiber's config. */
export const componentRuntimeParts = (
  component: CordisComponent,
  parentCtx: Context,
  config: ComponentConfig,
  extraInject: ReadonlyArray<string> = []
) => {
  const body = componentBody(component)
  const names = [...new Set([...componentInject(component), ...extraInject])]
  const requirements = names.map((name) => Plugin.service(name)())
  const effect = Effect.gen(function*() {
    const scope = yield* Scope.Scope
    const fiber = yield* Instance.Current
    const ctx = parentCtx.extend({ fiber, activeScope: scope })
    Reflect.set(fiber, "ctx", ctx)
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        delete config.effective
      })
    )
    yield* Effect.try({
      try: () => {
        const effective = ctx.fiber.resolveConfig(config.value)
        config.effective = effective
        return body(ctx, effective)
      },
      catch: pluginEntryFailed
    }).pipe(
      Effect.flatMap((result) =>
        isThenable(result)
          ? Effect.tryPromise({ try: () => Promise.resolve(result), catch: pluginEntryFailed })
          : Effect.succeed(result)
      ),
      Effect.flatMap((result) =>
        Effect.try({
          try: () => result == null ? undefined : ctx.effect(() => result as CordisEffectResult),
          catch: pluginEntryFailed
        })
      ),
      Effect.flatMap((dispose) =>
        isThenable(dispose)
          ? Effect.tryPromise({ try: () => Promise.resolve(dispose), catch: pluginEntryFailed })
          : Effect.void
      )
    )
  })
  return { requirements, effect }
}

export const componentToGraph = (
  component: CordisComponent,
  parentCtx: Context,
  initialConfig?: unknown,
  extraInject: ReadonlyArray<string> = []
) => {
  const config: ComponentConfig = { value: initialConfig }
  const { requirements, effect } = componentRuntimeParts(component, parentCtx, config, extraInject)
  const graph = Plugin.makeGraph([
    { requirements, provides: [], effect }
  ]) as Plugin.PluginGraph<never, never, never>
  return { graph, config }
}

export const resolvePluginMountName = (
  entry: CordisComponent,
  explicit?: string
): string | undefined => explicit ?? displayName(entry)
