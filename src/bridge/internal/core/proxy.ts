import { Effect, Exit, HashMap } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
import { locateFiberCtx } from "../contextShadow.ts"
import { admitsInject, getFiberInjectMeta, isFiberAncestor, isFiberClosing, providerRecord } from "../fiberInject.ts"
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
  const { self, registry, engineContext, services, mixinProps, getCtx } = options

  const hasProvided = (prop: string): boolean => {
    if (services.has(prop) || mixinProps.has(prop)) {
      return true
    }
    const tag = Plugin.service(prop)
    const realm = EngineContext.realmFor(engineContext, prop)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm)))
    return Exit.isSuccess(exit)
  }

  const readRegistry = (prop: string, strict: boolean): unknown => {
    const tag = Plugin.service(prop)
    const realm = EngineContext.realmFor(engineContext, prop)
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm, { strict })))
    return Exit.isSuccess(exit) ? getTraceable(getCtx(), exit.value) : undefined
  }

  /**
   * Cordis locate admission:
   * - local bag (own provide on this Context assemble)
   * - root fiber unrestricted (when not under an isolate shadow for the name)
   * - name in inject chain (non-isolated)
   * - provider fiber is self/ancestor (own provision lineage)
   */
  const mayAccess = (prop: string): boolean => {
    if (services.has(prop)) {
      return true
    }
    // Cordis locate uses def-site fiber when Context is a use/def shadow pair.
    const fiber = locateFiberCtx(getCtx()).fiber
    const meta = getFiberInjectMeta(fiber)
    // Cordis root (`!fiber.runtime`) is unrestricted; realm still scopes Registry.
    if (meta === undefined || meta.isRoot) {
      return true
    }

    const realm = EngineContext.realmFor(engineContext, prop)
    const record = providerRecord(realm, prop)
    const shadowed = HashMap.has(engineContext.isolateMap, prop)

    if (shadowed) {
      // Isolation cuts inject walk; only isolated own-provision lineage.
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

  const resolveService = (prop: string): unknown => {
    if (services.has(prop)) {
      return getTraceable(getCtx(), services.get(prop))
    }
    if (!mayAccess(prop)) {
      throw new Error(`cannot get property "${prop}" without inject`)
    }
    const fiber = locateFiberCtx(getCtx()).fiber
    const meta = getFiberInjectMeta(fiber)
    const isRoot = meta === undefined || meta.isRoot
    const realm = EngineContext.realmFor(engineContext, prop)
    const record = providerRecord(realm, prop)
    // Own-provision lineage is visible during Loading (Cordis `fiber.provisions`);
    // inject-admitted foreign services stay strict (owner must be Active).
    const ownLineage = record !== undefined && isFiberAncestor(fiber, record.fiber)

    // Cordis: inject-admitted access on a disposed/failed fiber → inactive,
    // even if an ancestor still holds the Registry binding (ownLineage true).
    // Allow while Scope finalizers run (dispose announces Disposed before close).
    if (!isRoot && admitsInject(fiber, prop)) {
      const status = Effect.runSync(fiber.status)
      if (status === "Failed") {
        throw new Error(`cannot get required service "${prop}" in inactive context`)
      }
      if (status === "Disposed" && !isFiberClosing(fiber)) {
        throw new Error(`cannot get required service "${prop}" in inactive context`)
      }
    }

    const value = readRegistry(prop, !ownLineage)
    if (value !== undefined) {
      return value
    }
    // Plugin fibers: isolation boundary with no local impl → without inject.
    if (!isRoot && HashMap.has(engineContext.isolateMap, prop)) {
      throw new Error(`cannot get property "${prop}" without inject`)
    }
    if (admitsInject(fiber, prop)) {
      throw new Error(`cannot get required service "${prop}" in inactive context`)
    }
    return undefined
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
      if (isSpecialProperty(prop)) {
        return Reflect.get(target, prop, receiver)
      }
      if (RESERVED.has(prop) || prop in target) {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }

      const error = new Error(`cannot get property "${prop}" without inject`)
      try {
        return self.waterfall(
          "internal/get",
          cordisArgs(getCtx(), prop, error),
          () => mixinProps.has(prop) ? resolveMixin(prop) : resolveService(prop)
        )
      } catch (e) {
        // Waterfall runs via Effect — thrown access Errors may not be `=== error`.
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

      const error = new Error(`cannot set property "${prop}" without provide`)
      try {
        const entry = mixinProps.get(prop)
        if (entry !== undefined) {
          return self.waterfall(
            "internal/set",
            cordisArgs(getCtx(), prop, value, error),
            () => {
              const service = typeof entry.source === "string"
                ? resolveService(entry.source)
                : entry.source
              if (service == null) {
                return false
              }
              return Reflect.set(service as object, entry.serviceKey, value, service as object)
            }
          ) as boolean
        }

        // Cordis: assignment only updates an already-provided service slot.
        if (!hasProvided(prop)) {
          throw error
        }

        return self.waterfall(
          "internal/set",
          cordisArgs(getCtx(), prop, value, error),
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
