import { Effect, Predicate, Scope } from "effect"
import * as Instance from "../../engine/Instance.ts"
import * as Plugin from "../../engine/Plugin.ts"
import type { Context } from "./core.ts"
import { symbols } from "./service.ts"

export type CordisPluginClass = {
  new(ctx: Context, config?: any): any
  readonly inject?: ReadonlyArray<string> | Record<string, unknown>
  readonly provide?: string | ReadonlyArray<string>
  readonly name?: string
}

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

const injectNames = (Ctor: CordisPluginClass): ReadonlyArray<string> => {
  const inject = Ctor.inject
  if (inject === undefined) {
    return []
  }
  if (Array.isArray(inject)) {
    return inject
  }
  return Object.keys(inject)
}

const displayName = (Ctor: CordisPluginClass): string | undefined => {
  if (Predicate.isString(Ctor.name) && Ctor.name.length > 0 && Ctor.name !== "Function") {
    return Ctor.name
  }
  if (Predicate.isString(Ctor.provide)) {
    return Ctor.provide
  }
  if (Array.isArray(Ctor.provide) && Predicate.isString(Ctor.provide[0])) {
    return Ctor.provide[0]
  }
  return undefined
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
  const requires = injectNames(Ctor).map((name) => Plugin.service(name))

  return Plugin.gen(requires, function*() {
    const scope = yield* Scope.Scope
    const fiber = yield* Instance.Current
    const childCtx = parentCtx.extend({ fiber })
    const instance = childCtx.runWithProvideScope(scope, () => new Ctor(childCtx, config))
    const init = instance?.[symbols.init]
    if (Predicate.isFunction(init)) {
      const result = init.call(instance)
      if (Predicate.isPromise(result)) {
        yield* Effect.promise(() => result)
      }
    }
  }) as Plugin.PluginGraph<never, never, never>
}

export const resolvePluginMountName = (
  entry: Plugin.PluginGraph<any, any, any> | CordisPluginClass,
  explicit?: string
): string | undefined => {
  if (explicit !== undefined) {
    return explicit
  }
  if (isCordisPluginClass(entry)) {
    return displayName(entry)
  }
  return undefined
}
