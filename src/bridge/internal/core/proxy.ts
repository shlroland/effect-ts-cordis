import { Effect, Exit, HashMap, Option } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
import { locateFiberCtx } from "../contextShadow.ts"
import { admitsInject, getFiberInjectMeta, isFiberAncestor, isFiberClosing, providerRecord } from "../fiberInject.ts"
import { symbols } from "../service.ts"
import { getTraceable } from "../traceable.ts"
import { cordisArgs, withProps } from "../utils.ts"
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

/** Cordis `prototype` / `then` / `_…` / numeric keys — pass through Reflect. */
const RESERVED_WORDS = new Set(["prototype", "then"])

const isSpecialProperty = (prop: string | symbol): prop is symbol =>
  typeof prop === "symbol"
  || RESERVED_WORDS.has(prop)
  || prop.startsWith("_")
  || Number.parseInt(prop, 10).toString() === prop

/**
 * Cordis `enhanceAccessError`: rebuild Error so stack points at the user call site
 * (proxy trap + this helper are stripped).
 */
export const enhanceAccessError = (placeholder: Error): Error => {
  const error = new Error(placeholder.message)
  const lines = error.stack?.split("\n")
  if (lines !== undefined && lines.length > 3) {
    lines.splice(0, 3, `Error: ${error.message}`)
    error.stack = lines.join("\n")
  }
  return error
}

const isAccessError = (e: unknown): e is Error =>
  e instanceof Error && (
    e.message.includes("without inject")
    || e.message.includes("without provide")
    || e.message.includes("inactive context")
  )

/** Cordis Proxy bag — reserved methods, mixin projection, internal/get|set waterfall. */
export const createContextProxy = (options: ContextProxyOptions): Context => {
  const { self, registry, services, mixinProps, getCtx } = options

  const hasProvided = (prop: string, accessCtx: Context): boolean => {
    if (services.has(prop) || mixinProps.has(prop)) {
      return true
    }
    const tag = Plugin.service(prop)
    const realm = EngineContext.realmFor(accessCtx.engineContext, prop)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm)))
    return Exit.isSuccess(exit)
  }

  const readRegistry = (prop: string, strict: boolean, accessCtx: Context): unknown => {
    const tag = Plugin.service(prop)
    const realm = EngineContext.realmFor(accessCtx.engineContext, prop)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm, { strict })))
    return Exit.isSuccess(exit) ? getTraceable(accessCtx, exit.value) : undefined
  }

  /**
   * Cordis locate admission:
   * - local bag (own provide on this Context assemble)
   * - root fiber unrestricted (when not under an isolate shadow for the name)
   * - name in inject chain (non-isolated)
   * - provider fiber is self/ancestor (own provision lineage)
   *
   * Fiber comes from locateFiberCtx(accessCtx) — shadow → def site.
   * Realm / isolate map comes from accessCtx.engineContext — shadow → use site.
   */
  const mayAccess = (prop: string, accessCtx: Context): boolean => {
    if (services.has(prop)) {
      return true
    }
    const fiber = locateFiberCtx(accessCtx).fiber
    const meta = getFiberInjectMeta(fiber)
    if (meta === undefined || meta.isRoot) {
      return true
    }

    const realm = EngineContext.realmFor(accessCtx.engineContext, prop)
    const record = providerRecord(realm, prop)
    const shadowed = HashMap.has(accessCtx.engineContext.isolateMap, prop)

    if (shadowed) {
      return record !== undefined
        && record.isolated
        && isFiberAncestor(fiber, record.fiber)
    }

    if (admitsInject(fiber, prop)) {
      return true
    }
    if (record !== undefined && isFiberAncestor(fiber, record.fiber)) {
      return true
    }
    return false
  }

  const resolveService = (prop: string, accessCtx: Context): unknown => {
    if (services.has(prop)) {
      return getTraceable(accessCtx, services.get(prop))
    }
    if (!mayAccess(prop, accessCtx)) {
      throw new Error(`cannot get property "${prop}" without inject`)
    }
    const fiber = locateFiberCtx(accessCtx).fiber
    const meta = getFiberInjectMeta(fiber)
    const isRoot = meta === undefined || meta.isRoot
    const realm = EngineContext.realmFor(accessCtx.engineContext, prop)
    const record = providerRecord(realm, prop)
    const ownLineage = record !== undefined && isFiberAncestor(fiber, record.fiber)

    const status = !isRoot && admitsInject(fiber, prop)
      ? Effect.runSync(fiber.status)
      : undefined

    if (status === "Failed") {
      throw new Error(`cannot get required service "${prop}" in inactive context`)
    }
    if (status === "Disposed" && !isFiberClosing(fiber)) {
      throw new Error(`cannot get required service "${prop}" in inactive context`)
    }

    if (status === "Unloading") {
      const tag = Plugin.service(prop)
      const realm = EngineContext.realmFor(accessCtx.engineContext, prop)
      const draining = Effect.runSync(registry.drainingValueOf(tag, realm))
      if (Option.isSome(draining)) {
        return getTraceable(accessCtx, draining.value)
      }
    }

    const value = readRegistry(prop, !ownLineage, accessCtx)
    if (value !== undefined) {
      return value
    }
    if (!isRoot && HashMap.has(accessCtx.engineContext.isolateMap, prop)) {
      throw new Error(`cannot get property "${prop}" without inject`)
    }
    if (admitsInject(fiber, prop)) {
      throw new Error(`cannot get required service "${prop}" in inactive context`)
    }
    return undefined
  }

  const resolveMixinReceiver = (proxyReceiver: unknown): unknown => {
    if (
      proxyReceiver != null
      && typeof proxyReceiver === "object"
      && Object.hasOwn(proxyReceiver as object, symbols.receiver)
    ) {
      return Reflect.get(proxyReceiver as object, symbols.receiver, proxyReceiver)
    }
    return proxyReceiver
  }

  const mixinAccessorTarget = (service: object, proxyReceiver: unknown): object => {
    const outer = resolveMixinReceiver(proxyReceiver)
    return outer != null && typeof outer === "object"
      ? withProps(outer as object, service)
      : service
  }

  const resolveMixin = (prop: string, accessCtx: Context, proxyReceiver?: unknown): unknown => {
    const entry = mixinProps.get(prop)
    if (entry === undefined) {
      return undefined
    }
    if (!mayAccess(entry.injectGate, accessCtx)) {
      throw new Error(`cannot get property "${prop}" without inject`)
    }
    const service = typeof entry.source === "string"
      ? resolveService(entry.source, accessCtx)
      : entry.source
    if (service == null) {
      return service
    }
    const mixin = mixinAccessorTarget(service as object, proxyReceiver)
    const value = Reflect.get(service as object, entry.serviceKey, mixin)
    return typeof value === "function" ? value.bind(mixin) : value
  }

  return new Proxy(self, {
    get(target, prop, receiver) {
      if (isSpecialProperty(prop)) {
        return Reflect.get(target, prop, receiver)
      }
      if (RESERVED.has(prop) || prop in target) {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== "function") {
          return value
        }
        // extend / isolate / intercept must keep the access receiver (shadow).
        // use / plugin / inject bind to assemble target so mounts strip shadow.
        if (prop === "extend" || prop === "isolate" || prop === "intercept") {
          return (...args: Array<unknown>) => Reflect.apply(value, receiver, args)
        }
        return value.bind(target)
      }

      const accessCtx = (receiver ?? getCtx()) as Context
      const error = new Error(`cannot get property "${prop}" without inject`)
      try {
        return self.waterfall(
          "internal/get",
          cordisArgs(accessCtx, prop, error),
          () =>
            mixinProps.has(prop)
              ? resolveMixin(prop, accessCtx, receiver)
              : resolveService(prop, accessCtx)
        )
      } catch (e) {
        throw isAccessError(e) ? enhanceAccessError(e) : e
      }
    },
    set(target, prop, value, receiver) {
      if (isSpecialProperty(prop)) {
        return Reflect.set(target, prop, value, receiver)
      }
      if (RESERVED.has(prop)) {
        return false
      }

      const accessCtx = (receiver ?? getCtx()) as Context
      const error = new Error(`cannot set property "${prop}" without provide`)
      try {
        const entry = mixinProps.get(prop)
        if (entry !== undefined) {
          return self.waterfall(
            "internal/set",
            cordisArgs(accessCtx, prop, value, error),
            () => {
              if (!mayAccess(entry.injectGate, accessCtx)) {
                throw new Error(`cannot set property "${prop}" without provide`)
              }
              const service = typeof entry.source === "string"
                ? resolveService(entry.source, accessCtx)
                : entry.source
              if (service == null) {
                return false
              }
              const mixin = mixinAccessorTarget(service as object, receiver)
              return Reflect.set(service as object, entry.serviceKey, value, mixin)
            }
          ) as boolean
        }

        if (!hasProvided(prop, accessCtx)) {
          throw error
        }

        return self.waterfall(
          "internal/set",
          cordisArgs(accessCtx, prop, value, error),
          () => {
            self.set(prop, value)
            return true
          }
        ) as boolean
      } catch (e) {
        throw isAccessError(e) ? enhanceAccessError(e) : e
      }
    }
  }) as Context
}
