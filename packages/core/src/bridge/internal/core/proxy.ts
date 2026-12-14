import { Effect, Exit, Option } from "effect"
import { types } from "node:util"
import * as Instance from "../../../engine/Instance.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
import { locateFiberCtx } from "../contextShadow.ts"
import { getFiberInjectMeta, isFiberAncestor } from "../fiberInject.ts"
import { symbols } from "../service.ts"
import { getTraceable, withCheckContext } from "../traceable.ts"
import { withProps } from "../utils.ts"
import { realmForContext } from "./realm.ts"
import type { AccessorEntry, Context, MixinEntry } from "./types.ts"
import { contextIsolate, RESERVED } from "./types.ts"

export type ContextProxyOptions = {
  readonly self: Context
  readonly registry: Registry.Registry
  readonly mixinProps: Map<string, MixinEntry>
  readonly accessorProps: Map<string, AccessorEntry>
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

// Reassembly inserts a proxy between extension objects. Skip the proxy itself so
// only extension properties are inherited, never a service lookup in the parent realm.
const inheritedExtensions = new WeakMap<object, object>()

const nearestExtension = (context: object | null | undefined): object | undefined => {
  if (context == null || context === Object.prototype) return
  return types.isProxy(context) ? inheritedExtensions.get(context) : context
}

/** Cordis Proxy bag — reserved methods, mixin projection, internal/get|set waterfall. */
export const createContextProxy = (options: ContextProxyOptions): Context => {
  const { self, registry, mixinProps, accessorProps, getCtx, parentContext } = options

  const hasProvided = (prop: string, accessCtx: Context): boolean => {
    if (mixinProps.has(prop) || accessorProps.has(prop)) {
      return true
    }
    const site = locateFiberCtx(accessCtx)
    const tag = Plugin.service(prop)()
    const realm = realmForContext(site, prop)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm)))
    return Exit.isSuccess(exit)
  }

  const contextOf = (fiber: Instance.Instance): Context | undefined =>
    (fiber as Instance.Instance & { readonly ctx?: Context }).ctx

  /**
   * Cordis `locate`: walk fibers from the def site. An isolate table that owns
   * `name` between the access site and a fiber blocks inherited inject.
   * The root fiber admits only when the access starts there.
   */
  const admittingFiber = (start: Context, name: string): Instance.Instance | undefined => {
    const origin = getFiberInjectMeta(start.fiber)
    if (origin === undefined || origin.isRoot) return start.fiber

    const realm = realmForContext(start, name)
    const owner = Option.getOrUndefined(Effect.runSync(registry.ownerOf(Plugin.service(name)(), realm)))
    let table: object | null = start[contextIsolate]
    let current: Instance.Instance | undefined = start.fiber
    while (current !== undefined) {
      // A fiber that provides `name` in this realm sees it before any isolate boundary.
      if (owner?.id === current.id) return current
      const fiberTable = contextOf(current)?.[contextIsolate]
      while (table !== null && table !== fiberTable) {
        if (Object.hasOwn(table, name)) return undefined
        table = Object.getPrototypeOf(table)
      }
      const meta = getFiberInjectMeta(current)
      if (meta === undefined || meta.isRoot) {
        return owner !== undefined && isFiberAncestor(start.fiber, owner.id) ? start.fiber : undefined
      }
      if (Object.hasOwn(meta.inject, name)) return current
      current = meta.parent
    }
    return undefined
  }

  const mayAccess = (prop: string, accessCtx: Context): boolean =>
    admittingFiber(locateFiberCtx(accessCtx), prop) !== undefined

  const resolveService = (prop: string, accessCtx: Context): unknown => {
    const site = locateFiberCtx(accessCtx)
    const fiber = admittingFiber(site, prop)
    if (fiber === undefined) {
      throw new Error(`cannot get property "${prop}" without inject`)
    }
    const tag = Plugin.service(prop)()
    const realm = realmForContext(site, prop)
    const meta = getFiberInjectMeta(fiber)
    const injected = meta !== undefined && !meta.isRoot && Object.hasOwn(meta.inject, prop)
    const owner = Option.getOrUndefined(Effect.runSync(registry.ownerOf(tag, realm)))
    const ownLineage = owner !== undefined && owner.id === fiber.id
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

    const result = Effect.runSync(
      Effect.exit(registry.get(tag, realm, { strict: !ownLineage }).pipe(withCheckContext(() => accessCtx)))
    )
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

  const extension = nearestExtension(parentContext)
  const proxy = new Proxy(self, {
    get(target, prop, receiver) {
      if (isSpecialProperty(prop)) {
        if (!Reflect.has(target, prop) && parentContext !== undefined) {
          return Reflect.get(parentContext, prop, receiver)
        }
        return Reflect.get(target, prop, receiver)
      }
      if (RESERVED.has(prop) || (prop in target && (prop !== "logger" || !hasProvided(prop, receiver as Context)))) {
        const value = Reflect.get(target, prop, receiver)
        if (prop === "logger") {
          return getTraceable((receiver ?? target) as Context, value)
        }
        if (typeof value !== "function") {
          return value
        }
        // Derived contexts carry shadow and event filter metadata on the receiver.
        // Mounts unwrap the shadow in the component registry and retain the use site.
        if (
          prop === "extend" || prop === "isolate" || prop === "intercept" || prop === "on" || prop === "once"
          || prop === "use" || prop === "plugin" || prop === "inject" || prop === "get" || prop === "hasProvided"
        ) {
          return (...args: Array<unknown>) => Reflect.apply(value, receiver, args)
        }
        return value.bind(target)
      }

      let current = extension
      while (current !== undefined) {
        if (Object.hasOwn(current, prop)) return Reflect.get(current, prop, receiver)
        current = nearestExtension(Object.getPrototypeOf(current))
      }

      const accessCtx = (receiver ?? getCtx()) as Context
      const error = new Error(`cannot get property "${prop}" without inject`)
      const accessor = accessorProps.get(prop)
      if (accessor !== undefined) {
        const traced = receiver != null && (typeof receiver === "object" || typeof receiver === "function")
          ? Reflect.get(receiver, symbols.receiver, receiver)
          : undefined
        return accessor.get.call(accessCtx, traced, error)
      }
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
    has(target, prop) {
      if (Reflect.has(target, prop)) return true
      return typeof prop === "string" && (accessorProps.has(prop) || mixinProps.has(prop))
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
      const accessor = accessorProps.get(prop)
      if (accessor !== undefined) {
        if (accessor.set === undefined) return false
        const traced = receiver != null && (typeof receiver === "object" || typeof receiver === "function")
          ? Reflect.get(receiver, symbols.receiver, receiver)
          : undefined
        return accessor.set.call(accessCtx, value, traced, error)
      }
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
  })
  if (extension !== undefined) inheritedExtensions.set(proxy, extension)
  return proxy
}
