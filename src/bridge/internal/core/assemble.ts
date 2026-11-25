import { Effect, Exit, Scope } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import type * as Instance from "../../../engine/Instance.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import { createShadowContext, shadowOf, unwrapShadow } from "../contextShadow.ts"
import { symbols } from "../service.ts"
import { getTraceable } from "../traceable.ts"
import { createEffectApi } from "./effect.ts"
import { createEventsBridge } from "./eventsBridge.ts"
import { ensureFiberGetEffects } from "./fiberEffects.ts"
import { createMixinApi } from "./mixin.ts"
import { createInjectApi, createPluginApi } from "./plugin.ts"
import { createProvideApi } from "./provide.ts"
import { createContextProxy } from "./proxy.ts"
import type { AssembleOptions, Context, ExtendMeta, MixinEntry } from "./types.ts"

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
  // Assigned after Proxy creation; class plugins receive the Proxy as `ctx`.
  let ctx: Context

  const reassemble = (
    next: {
      readonly fiber?: typeof fiber
      readonly engineContext?: typeof engineContext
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

  const provideApi = createProvideApi({
    registry,
    engineContext,
    services,
    tags,
    getFiber: () => fiber
  })

  const effect = createEffectApi({
    fiber,
    fiberEffects,
    getProvideScope: provideApi.getProvideScope
  })

  const mixin = createMixinApi({ mixinProps, effect })

  const eventsApi = createEventsBridge({ fiber, events, runtimeScope, effect })

  const plugin = createPluginApi({
    fiber,
    registry,
    events,
    engineContext,
    getCtx: () => ctx
  })
  const inject = createInjectApi(plugin)

  const get = (name: string): unknown => {
    if (services.has(name)) {
      return getTraceable(ctx, services.get(name))
    }
    const tag = Plugin.service(name)
    const realm = EngineContext.realmFor(engineContext, name)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm, { strict: true })))
    return Exit.isSuccess(exit) ? getTraceable(ctx, exit.value) : undefined
  }

  const hasProvided = (name: string): boolean => {
    if (services.has(name) || mixinProps.has(name)) {
      return true
    }
    const tag = Plugin.service(name)
    const realm = EngineContext.realmFor(engineContext, name)
    return Exit.isSuccess(Effect.runSync(Effect.exit(registry.get(tag, realm))))
  }

  const self = {
    fiber,
    registry,
    events,
    engineContext,
    provide: provideApi.provide,
    set: provideApi.set,
    runWithProvideScope: provideApi.runWithProvideScope,
    getProvideScope: provideApi.getProvideScope,
    hasProvided,
    // `this` may be a shadow Context (Object.create(useSite)); do not close over assemble `ctx`.
    extend(this: Context, meta: ExtendMeta = {}) {
      const nextFiber = meta.fiber as Instance.Instance | undefined
      const nextEngine = meta.engineContext as EngineContext.EngineContext | undefined
      const metaShadow = meta[symbols.shadow] as Context | undefined
      const bagKeys = Reflect.ownKeys(meta).filter(
        (key) => key !== "fiber" && key !== "engineContext" && key !== symbols.shadow
      )

      // Structural reassemble when fiber / engineContext change; else keep use-site.
      let useBase: Context = nextFiber !== undefined || nextEngine !== undefined
        ? reassemble({
          ...(nextFiber !== undefined ? { fiber: nextFiber } : {}),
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
    isolate(name: string, label?: string | symbol): Context {
      return reassemble({
        engineContext: EngineContext.isolate(engineContext, name, label)
      })
    },
    intercept(name: string, config: EngineContext.InterceptFragment): Context {
      return reassemble({
        engineContext: EngineContext.intercept(engineContext, name, config)
      })
    },
    mixin,
    effect,
    plugin,
    use: plugin,
    inject,
    get,
    ...eventsApi
  } satisfies Context

  ctx = createContextProxy({
    self,
    registry,
    engineContext,
    services,
    mixinProps,
    getCtx: () => ctx
  })
  return ctx
}
