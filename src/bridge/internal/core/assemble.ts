import { Effect, Exit, Option, type Scope } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import type * as Instance from "../../../engine/Instance.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import { createShadowContext, shadowOf, unwrapShadow } from "../contextShadow.ts"
import { asCordisFiber, type CordisFiber, resolveCordisConfig } from "../fiberControl.ts"
import { symbols } from "../service.ts"
import { getTraceable } from "../traceable.ts"
import { createEffectApi } from "./effect.ts"
import { createEventsBridge } from "./eventsBridge.ts"
import { bindLogger, type Logger } from "./logger.ts"
import { createMixinApi } from "./mixin.ts"
import { createComponentRegistry } from "./plugin.ts"
import { createProvideApi } from "./provide.ts"
import { createContextProxy } from "./proxy.ts"
import { createRealmStore, loaderContext, realmForContext } from "./realm.ts"
import {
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
  const { fiber, registry, events, engineContext, runtimeScope, activeScope, parentContext } = options
  const runtimes = options.runtimes ?? new Map()
  const mixinProps = options.mixinProps ?? new Map<string, MixinEntry>()
  // Assigned after Proxy creation; class plugins receive the Proxy as `ctx`.
  let ctx: Context

  const reassemble = (
    next: {
      readonly fiber?: typeof fiber
      readonly activeScope?: Scope.Scope | undefined
      readonly engineContext?: typeof engineContext
      readonly parentContext: Context
    }
  ): Context => {
    const nextFiber = next.fiber ?? fiber
    return assemble({
      fiber: nextFiber,
      registry,
      events,
      engineContext: next.engineContext ?? engineContext,
      runtimeScope: next.fiber === undefined ? runtimeScope : nextFiber.scope,
      activeScope: next.activeScope ?? (next.fiber === undefined ? activeScope : undefined),
      parentContext: next.parentContext,
      mixinProps,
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
  const mixin = createMixinApi({ mixinProps, effect })

  const eventsApi = createEventsBridge(events, scopedEffect)

  const components = createComponentRegistry({
    fiber,
    registry,
    events,
    getCtx: () => ctx,
    runtimes
  })

  function get(this: Context, name: string): unknown {
    const tag = Plugin.service(name)
    const realm = realmForContext(this, name)
    const owner = Effect.runSync(registry.ownerOf(tag, realm))
    const strict = Option.isNone(owner) || owner.value.id !== fiber.id
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm, { strict })))
    return Exit.isSuccess(exit) ? getTraceable(this, exit.value) : undefined
  }

  function hasProvided(this: Context, name: string): boolean {
    if (mixinProps.has(name)) {
      return true
    }
    const tag = Plugin.service(name)
    const realm = realmForContext(this, name)
    return Exit.isSuccess(Effect.runSync(Effect.exit(registry.get(tag, realm))))
  }

  let logger: Logger | undefined
  const self = {
    get [contextRoot]() {
      return parentContext?.[contextRoot] ?? ctx
    },
    [contextIsolate]: parentContext?.[contextIsolate] ?? Object.create(null),
    [contextIntercept]: parentContext?.[contextIntercept] ?? Object.create(null),
    baseUrl: parentContext?.baseUrl,
    get logger() {
      return logger ??= bindLogger(ctx, parentContext?.logger)
    },
    set logger(source: Logger) {
      logger = bindLogger(ctx, source)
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
      provide: provideApi.provide,
      store: createRealmStore(registry, () => ctx[contextRoot], components),
      notify: (names: ReadonlyArray<string>) => {
        if (names.length > 0) Effect.runSync(registry.notify())
      }
    },
    serviceRegistry: registry,
    engineContext,
    provide: provideApi.provide,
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
      return reassemble({
        parentContext: unwrapShadow(this),
        engineContext: EngineContext.isolate(engineContext, name, label)
      })
    },
    intercept(this: Context, name: string, config: EngineContext.InterceptFragment): Context {
      return reassemble({
        parentContext: unwrapShadow(this),
        engineContext: EngineContext.intercept(engineContext, name, config)
      })
    },
    mixin,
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
    parentContext,
    getCtx: () => ctx
  })
  if (parentContext === undefined) {
    ctx.on(
      "internal/config",
      (fiber: CordisFiber, next: () => unknown) => resolveCordisConfig(fiber.runtime?.Config, next())
    )
  }
  return ctx
}
