import { Effect, Exit } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
import { getTraceable } from "../traceable.ts"
import { cordisArgs } from "../utils.ts"
import type { Context, MixinEntry } from "./types.ts"
import { RESERVED } from "./types.ts"

export type ContextProxyOptions = {
  readonly self: Context
  readonly registry: Registry.Registry
  readonly engineContext: EngineContext.EngineContext
  readonly services: Map<string, unknown>
  readonly mixinProps: Map<string, MixinEntry>
  readonly getCtx: () => Context
}

/** Cordis Proxy bag — reserved methods, mixin projection, internal/get|set waterfall. */
export const createContextProxy = (options: ContextProxyOptions): Context => {
  const { self, registry, engineContext, services, mixinProps, getCtx } = options

  const resolveService = (prop: string): unknown => {
    if (services.has(prop)) {
      return getTraceable(getCtx(), services.get(prop))
    }
    // Native Plugin.effect provides land in Registry only — resolve same key (R1).
    const tag = Plugin.service(prop)
    const realm = EngineContext.realmFor(engineContext, prop)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm)))
    return Exit.isSuccess(exit) ? getTraceable(getCtx(), exit.value) : undefined
  }

  const resolveMixin = (prop: string): unknown => {
    const entry = mixinProps.get(prop)
    if (entry === undefined) {
      return undefined
    }
    const service = typeof entry.source === "string"
      ? resolveService(entry.source)
      : entry.source
    if (service == null) {
      return service
    }
    const value = Reflect.get(service as object, entry.serviceKey, service as object)
    return typeof value === "function" ? value.bind(service) : value
  }

  return new Proxy(self, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop, receiver)
      }
      if (RESERVED.has(prop) || prop in target) {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }

      const error = new Error(`cannot get property "${prop}" without inject`)
      return self.waterfall(
        "internal/get",
        cordisArgs(getCtx(), prop, error),
        () => mixinProps.has(prop) ? resolveMixin(prop) : resolveService(prop)
      )
    },
    set(_target, prop, value) {
      if (typeof prop === "symbol") {
        return false
      }
      if (RESERVED.has(prop)) {
        return false
      }

      const error = new Error(`cannot set property "${prop}" without provide`)
      return self.waterfall(
        "internal/set",
        cordisArgs(getCtx(), prop, value, error),
        () => {
          const entry = mixinProps.get(prop)
          if (entry !== undefined) {
            const service = typeof entry.source === "string"
              ? resolveService(entry.source)
              : entry.source
            if (service == null) {
              return false
            }
            return Reflect.set(service as object, entry.serviceKey, value, service as object)
          }
          const tag = Plugin.service(prop)
          const realm = EngineContext.realmFor(engineContext, prop)
          const existing = Effect.runSync(Effect.exit(registry.get(tag, realm)))
          if (Exit.isSuccess(existing) || services.has(prop)) {
            services.delete(prop)
            Effect.runSync(registry.unregister(tag, realm))
          }
          self.provide(prop, value)
          return true
        }
      ) as boolean
    }
  }) as Context
}
