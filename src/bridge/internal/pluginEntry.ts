import { Effect, Predicate, Schema, Scope } from "effect"
import * as Instance from "../../engine/Instance.ts"
import * as Plugin from "../../engine/Plugin.ts"
import type { Context } from "./core/types.ts"
import { setStickyError } from "./fiberMeta.ts"
import { getCordisMount, registerCordisMount } from "./fiberMount.ts"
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

export const isPluginGraph = (
  value: unknown
): value is Plugin.PluginGraph<any, any, any> =>
  Predicate.isObject(value)
  && Predicate.isNotNullish(value)
  && Array.isArray((value as unknown as Plugin.PluginGraph<any, any, any>).nodes)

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

export const componentInject = (component: CordisComponent): ReadonlyArray<string> =>
  injectNames((component as CordisPluginBase).inject)

export const componentInjectMap = (component: CordisComponent): CordisInject | undefined =>
  (component as CordisPluginBase).inject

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

/**
 * Register a Cordis apply/fn return value as an effect while `provideScope` is active.
 * Empty / invalid-nullish returns are ignored; non-disposer values throw via `effect`.
 */
const collectReturnEffect = (
  childCtx: Context,
  scope: Scope.Scope,
  result: unknown
): Effect.Effect<void> => {
  if (result == null) {
    return Effect.void
  }
  return Effect.sync(() => {
    childCtx.runWithProvideScope(scope, () => {
      childCtx.effect(() => result as CordisEffectResult)
    })
  })
}

/**
 * Wrap a Cordis class plugin as a single-node Plugin graph.
 * Construction runs under Instance supervision with `Scope.Scope` = activeScope;
 * Cordis childCtx: `parent.extend({ fiber: Instance.Current })`;
 * `runWithProvideScope` makes `Service`/`provide` finalizers unload with the plugin.
 */
export const classToGraph = (
  Ctor: CordisPluginClass,
  parentCtx: Context,
  config?: unknown
): Plugin.PluginGraph<never, never, never> => {
  const requires = componentInject(Ctor).map((name) => Plugin.service(name))

  return Plugin.gen(requires, function*() {
    const scope = yield* Scope.Scope
    const fiber = yield* Instance.Current
    const childCtx = parentCtx.extend({ fiber })
    // Cordis `fiber.ctx` — keep a live Context on the Instance for post-mount access.
    Object.defineProperty(fiber, "ctx", {
      configurable: true,
      enumerable: false,
      writable: true,
      value: childCtx
    })
    const existing = getCordisMount(fiber)
    if (existing === undefined) {
      registerCordisMount(fiber, {
        config,
        scope,
        ctx: childCtx,
        run: (ctx, cfg) => {
          const instance = new Ctor(ctx, cfg)
          const init = instance?.[symbols.init]
          if (Predicate.isFunction(init)) {
            return init.call(instance)
          }
          return undefined
        }
      })
    } else {
      existing.scope = scope
      existing.ctx = childCtx
    }
    const liveConfig = getCordisMount(fiber)!.config
    const instance = yield* Effect.try({
      try: () => childCtx.runWithProvideScope(scope, () => new Ctor(childCtx, liveConfig)),
      catch: (error) => {
        const err = pluginEntryFailed(error)
        setStickyError(fiber, err)
        return err
      }
    })
    const init = instance?.[symbols.init]
    if (Predicate.isFunction(init)) {
      // Cordis `[Service.init]`: disposer / Promise / sync·async generator yields.
      // Await thenables so load stays in Loading until init settles (inject gate).
      const result = yield* Effect.try({
        try: () => init.call(instance),
        catch: (error) => {
          const err = pluginEntryFailed(error)
          setStickyError(fiber, err)
          return err
        }
      })
      if (result != null) {
        if (isThenable(result)) {
          const resolved = yield* Effect.tryPromise({
            try: () => Promise.resolve(result),
            catch: (error) => {
              const err = pluginEntryFailed(error)
              setStickyError(fiber, err)
              return err
            }
          })
          if (resolved != null) {
            yield* collectReturnEffect(childCtx, scope, resolved)
          }
        } else {
          yield* collectReturnEffect(childCtx, scope, result)
        }
      }
    }
  }) as Plugin.PluginGraph<never, never, never>
}

/**
 * Wrap a Cordis function or `{ apply }` plugin.
 * Runs under childCtx + provideScope; return value (disposer / Promise) is collected as effect.
 */
export const applyToGraph = (
  component: CordisPluginFunction | CordisPluginObject,
  parentCtx: Context,
  config?: unknown
): Plugin.PluginGraph<never, never, never> => {
  const requires = componentInject(component).map((name) => Plugin.service(name))
  const run: (ctx: Context, config?: unknown) => unknown = isCordisPluginObject(component)
    ? (ctx, cfg) => (component as CordisPluginObject).apply(ctx, cfg)
    : (ctx, cfg) => (component as CordisPluginFunction)(ctx, cfg)

  return Plugin.gen(requires, function*() {
    const scope = yield* Scope.Scope
    const fiber = yield* Instance.Current
    const childCtx = parentCtx.extend({ fiber })
    // Cordis `fiber.ctx` — keep a live Context on the Instance for post-mount access.
    Object.defineProperty(fiber, "ctx", {
      configurable: true,
      enumerable: false,
      writable: true,
      value: childCtx
    })
    const existing = getCordisMount(fiber)
    if (existing === undefined) {
      registerCordisMount(fiber, {
        config,
        scope,
        ctx: childCtx,
        run: (ctx, cfg) => run(ctx, cfg)
      })
    } else {
      existing.scope = scope
      existing.ctx = childCtx
    }
    const liveConfig = getCordisMount(fiber)!.config
    const result = yield* Effect.try({
      try: () => childCtx.runWithProvideScope(scope, () => run(childCtx, liveConfig)),
      catch: (error) => {
        const err = pluginEntryFailed(error)
        setStickyError(fiber, err)
        return err
      }
    })
    if (isThenable(result)) {
      const resolved = yield* Effect.tryPromise({
        try: () => Promise.resolve(result),
        catch: (error) => {
          const err = pluginEntryFailed(error)
          setStickyError(fiber, err)
          return err
        }
      })
      yield* collectReturnEffect(childCtx, scope, resolved)
    } else {
      yield* collectReturnEffect(childCtx, scope, result)
    }
  }) as Plugin.PluginGraph<never, never, never>
}

/** Class / fn / `{ apply }` → Plugin graph. */
export const componentToGraph = (
  component: CordisComponent,
  parentCtx: Context,
  config?: unknown
): Plugin.PluginGraph<never, never, never> => {
  if (isCordisPluginClass(component)) {
    return classToGraph(component, parentCtx, config)
  }
  return applyToGraph(component, parentCtx, config)
}

export const resolvePluginMountName = (
  entry: Plugin.PluginGraph<any, any, any> | CordisComponent,
  explicit?: string
): string | undefined => {
  if (explicit !== undefined) {
    return explicit
  }
  if (isPluginGraph(entry)) {
    return undefined
  }
  return displayName(entry)
}
