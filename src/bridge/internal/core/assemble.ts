import { Effect, Exit, Scope } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import * as Plugin from "../../../engine/Plugin.ts"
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

  const self = {
    fiber,
    registry,
    events,
    engineContext,
    provide: provideApi.provide,
    set: provideApi.set,
    runWithProvideScope: provideApi.runWithProvideScope,
    extend(meta: ExtendMeta = {}) {
      return reassemble(meta)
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
