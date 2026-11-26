import { Effect, Predicate, Schema, Scope } from "effect"
import * as Instance from "../../engine/Instance.ts"
import * as Plugin from "../../engine/Plugin.ts"
import type { Context } from "./core/types.ts"
import { setStickyError } from "./fiberMeta.ts"
import { resolveCordisConfig } from "./fiberMount.ts"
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

const componentBody = (component: CordisComponent) => {
  if (isCordisPluginClass(component)) {
    return (ctx: Context, config: unknown): unknown => {
      const plugin = new component(ctx, config)
      const init = plugin?.[symbols.init]
      return Predicate.isFunction(init) ? init.call(plugin) : undefined
    }
  }
  return typeof component === "function"
    ? (ctx: Context, config: unknown): unknown => component(ctx, config)
    : (ctx: Context, config: unknown): unknown => component.apply(ctx, config)
}

export const componentToGraph = (
  component: CordisComponent,
  parentCtx: Context,
  initialConfig?: unknown
) => {
  const body = componentBody(component)
  const config = { value: initialConfig }
  const requires = componentInject(component).map((name) => Plugin.service(name))
  const graph = Plugin.gen(requires, function*() {
    const scope = yield* Scope.Scope
    const fiber = yield* Instance.Current
    const ctx = parentCtx.extend({ fiber, activeScope: scope })
    Reflect.set(fiber, "ctx", ctx)
    yield* Effect.try({
      try: () => body(ctx, resolveCordisConfig(component.Config, config.value)),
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
      ),
      Effect.tapError((error) => Effect.sync(() => setStickyError(fiber, error)))
    )
  }) as Plugin.PluginGraph<never, never, never>
  return { graph, config }
}

export const resolvePluginMountName = (
  entry: CordisComponent,
  explicit?: string
): string | undefined => explicit ?? displayName(entry)
