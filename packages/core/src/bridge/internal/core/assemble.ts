import { Effect, Exit, Option, type Scope } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import type * as Instance from "../../../engine/Instance.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import { createShadowContext, locateFiberCtx, shadowOf, unwrapShadow } from "../contextShadow.ts"
import { asCordisFiber, type CordisFiber, resolveCordisConfig } from "../fiberControl.ts"
import { symbols } from "../service.ts"
import { getTraceable, withCheckContext } from "../traceable.ts"
import { createAccessorApi } from "./accessor.ts"
import { createEffectApi } from "./effect.ts"
import { createEventsBridge } from "./eventsBridge.ts"
import { type Logger as FacadeLogger, loggerFor, replaceLogger } from "./logger.ts"
import { createMixinApi } from "./mixin.ts"
import { createComponentRegistry } from "./plugin.ts"
import { createProvideApi } from "./provide.ts"
import { createContextProxy } from "./proxy.ts"
import { createRealmStore, loaderContext, realmForContext } from "./realm.ts"
import {
  type AccessorEntry,
  type AssembleOptions,
  type Context,
  contextIntercept,
  contextIsolate,
  contextRoot,
  type ExtendMeta,
  type MixinEntry
} from "./types.ts"

/**
 * Build a Cordis-shaped Context over an existing L1 runtime (S6.R0).
 * Does not create Registry / Events / root — use {@link from} or {@link make}.
 */
export const assemble = (options: AssembleOptions): Context => {
  const { fiber, registry, events, logger, engineContext, runtimeScope, activeScope, parentContext } = options
  const runtimes = options.runtimes ?? new Map()
  const mixinProps = options.mixinProps ?? new Map<string, MixinEntry>()
  const accessorProps = options.accessorProps ?? new Map<string, AccessorEntry>()
  const declaredServices = options.declaredServices ?? new Set<string>()
  // Assigned after Proxy creation; class plugins receive the Proxy as `ctx`.
  let ctx: Context

  const reassemble = (
    next: {
      readonly fiber?: typeof fiber
      readonly activeScope?: Scope.Scope | undefined
      readonly engineContext?: typeof engineContext
      readonly parentContext: Context
      readonly isolateRecord?: Record<string, symbol>
    }
  ): Context => {
    const nextFiber = next.fiber ?? fiber
    return assemble({
      fiber: nextFiber,
      registry,
      events,
      engineContext: next.engineContext ?? engineContext,
      logger,
      runtimeScope: next.fiber === undefined ? runtimeScope : nextFiber.scope,
      activeScope: next.activeScope ?? (next.fiber === undefined ? activeScope : undefined),
      parentContext: next.parentContext,
      mixinProps,
      accessorProps,
      declaredServices,
      ...(next.isolateRecord !== undefined ? { isolateRecord: next.isolateRecord } : {}),
      runtimes
    })
  }

  const resolvedContext = loaderContext(engineContext, () => ctx)
  const provideApi = createProvideApi({
    registry,
    engineContext: resolvedContext,
    getContext: () => ctx,
    fiber,
    activeScope
  })

  const scopedEffect = createEffectApi({
    fiber,
    scope: activeScope ?? fiber.scope
  })

  const effect: Context["effect"] = (execute) => scopedEffect(() => execute())
  const mixin = createMixinApi({ mixinProps, accessorProps, effect })
  const accessor = createAccessorApi({ accessorProps, mixinProps, declaredServices, effect })
  const provide = (name: string, value?: unknown, check?: () => boolean) => {
    if (accessorProps.has(name)) {
      throw new Error(`property "${name}" is already declared as accessor`)
    }
    const dispose = provideApi.provide(name, value, check)
    declaredServices.add(name)
    return dispose
  }

  const eventsApi = createEventsBridge(events, scopedEffect)

  const components = createComponentRegistry({
    fiber,
    registry,
    events,
    getCtx: () => ctx,
    runtimes
  })

  function get(this: Context, name: string): unknown {
    const site = locateFiberCtx(this)
    const tag = Plugin.service(name)()
    const realm = realmForContext(site, name)
    const owner = Effect.runSync(registry.ownerOf(tag, realm))
    const strict = Option.isNone(owner) || owner.value.id !== fiber.id
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm, { strict }).pipe(withCheckContext(() => this))))
    return Exit.isSuccess(exit) ? getTraceable(this, exit.value) : undefined
  }

  function hasProvided(this: Context, name: string): boolean {
    if (mixinProps.has(name) || accessorProps.has(name)) {
      return true
    }
    const site = locateFiberCtx(this)
    const tag = Plugin.service(name)()
    const realm = realmForContext(site, name)
    return Exit.isSuccess(Effect.runSync(Effect.exit(registry.get(tag, realm))))
  }

  const reflectProps: Context["reflect"]["props"] = new Proxy(Object.create(null), {
    get(_target, name) {
      if (typeof name !== "string") return undefined
      const hooks = accessorProps.get(name)
      if (hooks !== undefined) return { type: "accessor", ...hooks }
      if (mixinProps.has(name)) return { type: "accessor" }
      if (declaredServices.has(name) || hasProvided.call(ctx, name)) return { type: "service" }
    }
  })

  const self = {
    get [contextRoot]() {
      return parentContext?.[contextRoot] ?? ctx
    },
    [contextIsolate]: options.isolateRecord ?? parentContext?.[contextIsolate] ?? Object.create(null),
    [contextIntercept]: parentContext?.[contextIntercept] ?? Object.create(null),
    baseUrl: parentContext?.baseUrl,
    get logger() {
      return loggerFor(parentContext?.[contextRoot] ?? ctx, logger)
    },
    set logger(source: FacadeLogger) {
      replaceLogger(parentContext?.[contextRoot] ?? ctx, source)
    },
    fiber: asCordisFiber(fiber, registry).instance,
    get registry() {
      const context = unwrapShadow(this)
      return context === ctx ? components : {
        ...components,
        plugin: components.plugin.bind(context)
      }
    },
    reflect: {
      provide,
      props: reflectProps,
      store: createRealmStore(registry, () => ctx[contextRoot], components),
      notify: (names: ReadonlyArray<string>) => {
        if (names.length > 0) Effect.runSync(registry.notify())
      }
    },
    serviceRegistry: registry,
    engineContext,
    provide,
    set: provideApi.set,
    activeScope,
    hasProvided,
    // `this` may be a shadow Context (Object.create(useSite)); do not close over assemble `ctx`.
    extend(this: Context, meta: ExtendMeta = {}) {
      const nextFiber = meta.fiber as Instance.Instance | undefined
      const nextEngine = meta.engineContext as EngineContext.EngineContext | undefined
      const metaShadow = meta[symbols.shadow] as Context | undefined
      const bagKeys = Reflect.ownKeys(meta).filter(
        (key) => key !== "fiber" && key !== "engineContext" && key !== "activeScope" && key !== symbols.shadow
      )

      // Structural reassemble when fiber / engineContext change; else keep use-site.
      let useBase: Context = nextFiber !== undefined || nextEngine !== undefined || meta.activeScope !== undefined
        ? reassemble({
          parentContext: unwrapShadow(this),
          ...(nextFiber !== undefined ? { fiber: nextFiber } : {}),
          activeScope: meta.activeScope,
          ...(nextEngine !== undefined ? { engineContext: nextEngine } : {})
        })
        : unwrapShadow(this)

      if (bagKeys.length > 0) {
        const withBag = Object.create(useBase) as Context
        for (const key of bagKeys) {
          const desc = Reflect.getOwnPropertyDescriptor(meta, key)
          if (desc !== undefined) {
            Object.defineProperty(withBag, key, desc)
          }
        }
        useBase = withBag
      }

      // Cordis: preserve / install shadow def-site on the use-site wrapper.
      const defSite = metaShadow ?? shadowOf(this)
      if (defSite !== undefined) {
        return createShadowContext(useBase, defSite)
      }
      return useBase
    },
    isolate(this: Context, name: string, label?: string | symbol): Context {
      const realm = label ?? Symbol(name)
      const realms = Object.create(this[contextIsolate]) as Record<string, symbol>
      if (typeof realm === "symbol") realms[name] = realm
      return reassemble({
        parentContext: unwrapShadow(this),
        engineContext: EngineContext.isolate(this.engineContext, name, realm),
        isolateRecord: realms
      })
    },
    intercept(this: Context, name: string, config: EngineContext.InterceptFragment): Context {
      return reassemble({
        parentContext: unwrapShadow(this),
        engineContext: EngineContext.intercept(engineContext, name, config)
      })
    },
    mixin,
    accessor,
    effect,
    plugin: components.plugin,
    use: components.plugin,
    inject: (inject, apply) => components.plugin({ inject, apply, name: apply.name || "inject" }),
    get,
    ...eventsApi
  } satisfies Context

  ctx = createContextProxy({
    self,
    registry,
    mixinProps,
    accessorProps,
    parentContext,
    getCtx: () => ctx
  })
  if (!("ctx" in fiber)) Reflect.set(fiber, "ctx", ctx)
  if (parentContext === undefined) {
    ctx.on(
      "internal/config",
      // Only resolve config for components in this context tree.
      (fiber: CordisFiber, next: () => unknown) =>
        fiber.parent[contextRoot] === ctx ? resolveCordisConfig(fiber.runtime?.Config, next()) : next()
    )
  }
  return ctx
}
