import { Effect, Exit, HashMap, Option } from "effect"
import * as Instance from "../../../engine/Instance.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
import { locateFiberCtx } from "../contextShadow.ts"
import { admitsInject, getFiberInjectMeta, isFiberAncestor } from "../fiberInject.ts"
import { symbols } from "../service.ts"
import { getTraceable } from "../traceable.ts"
import { withProps } from "../utils.ts"
import { entryRealm, realmForContext } from "./realm.ts"
import type { Context, MixinEntry } from "./types.ts"
import { RESERVED } from "./types.ts"

export type ContextProxyOptions = {
  readonly self: Context
  readonly registry: Registry.Registry
  readonly mixinProps: Map<string, MixinEntry>
  readonly getCtx: () => Context
  readonly parentContext: Context | undefined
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
  const { self, registry, mixinProps, getCtx, parentContext } = options

  const hasProvided = (prop: string, accessCtx: Context): boolean => {
    if (mixinProps.has(prop)) {
      return true
    }
    const tag = Plugin.service(prop)
    const realm = realmForContext(accessCtx, prop)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm)))
    return Exit.isSuccess(exit)
  }

  const mayAccess = (prop: string, accessCtx: Context): boolean => {
    const fiber = locateFiberCtx(accessCtx).fiber
    const meta = getFiberInjectMeta(fiber)
    if (meta === undefined || meta.isRoot) return true

    const realm = realmForContext(accessCtx, prop)
    const owner = Option.getOrUndefined(Effect.runSync(registry.ownerOf(Plugin.service(prop), realm)))
    const ownLineage = owner !== undefined && isFiberAncestor(fiber, owner.id)
    if (entryRealm(accessCtx, prop) === undefined && HashMap.has(accessCtx.engineContext.isolateMap, prop)) {
      return ownLineage && owner.isolated === true
    }
    return ownLineage || admitsInject(fiber, prop)
  }

  const resolveService = (prop: string, accessCtx: Context): unknown => {
    if (!mayAccess(prop, accessCtx)) {
      throw new Error(`cannot get property "${prop}" without inject`)
    }
    const fiber = locateFiberCtx(accessCtx).fiber
    const tag = Plugin.service(prop)
    const realm = realmForContext(accessCtx, prop)
    const injected = admitsInject(fiber, prop)
    const owner = Option.getOrUndefined(Effect.runSync(registry.ownerOf(tag, realm)))
    const ownLineage = owner !== undefined && isFiberAncestor(fiber, owner.id)
    if (injected && owner?.id !== fiber.id) {
      const status = Effect.runSync(fiber.status)
      if (status === "Failed" || (status === "Disposed" && !Instance.isDisposing(fiber))) {
        throw new Error(`cannot get required service "${prop}" in inactive context`)
      }
      let consumer: Instance.Instance | undefined = fiber
      while (consumer !== undefined) {
        const committed = Effect.runSync(registry.bindingForDependent(tag, realm, consumer.id))
        if (Option.isSome(committed)) return getTraceable(accessCtx, committed.value.value)
        consumer = getFiberInjectMeta(consumer)?.parent
      }
    }

    const result = Effect.runSync(Effect.exit(registry.get(tag, realm, { strict: !ownLineage })))
    if (Exit.isSuccess(result)) return getTraceable(accessCtx, result.value)
    if (injected) throw new Error(`cannot get required service "${prop}" in inactive context`)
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
        if (typeof prop === "symbol" && !Reflect.has(target, prop) && parentContext !== undefined) {
          return Reflect.get(parentContext, prop)
        }
        return Reflect.get(target, prop, receiver)
      }
      if (RESERVED.has(prop) || (prop in target && (prop !== "logger" || !hasProvided(prop, receiver)))) {
        const value = Reflect.get(target, prop, receiver)
        if (prop === "logger" || typeof value !== "function") {
          return value
        }
        // Derived contexts carry shadow and event filter metadata on the receiver.
        // use / plugin / inject bind to assemble target so mounts strip shadow.
        if (
          prop === "extend" || prop === "isolate" || prop === "intercept" || prop === "on" || prop === "once"
          || prop === "use" || prop === "plugin" || prop === "get" || prop === "hasProvided"
        ) {
          return (...args: Array<unknown>) => Reflect.apply(value, receiver, args)
        }
        return value.bind(target)
      }

      const accessCtx = (receiver ?? getCtx()) as Context
      const error = new Error(`cannot get property "${prop}" without inject`)
      try {
        return self.waterfall(
          "internal/get",
          accessCtx,
          prop,
          error,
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
      if (isSpecialProperty(prop) || prop === "baseUrl" || prop === "logger") {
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
            accessCtx,
            prop,
            value,
            error,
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
          accessCtx,
          prop,
          value,
          error,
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
