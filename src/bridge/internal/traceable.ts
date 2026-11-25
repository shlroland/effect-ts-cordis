import { Effect, Exit, Predicate } from "effect"
import * as EngineContext from "../../engine/EngineContext.ts"
import * as Plugin from "../../engine/Plugin.ts"
import { currentDefSite, runWithDefSite } from "./contextShadow.ts"
import type { Context } from "./core/types.ts"
import { symbols } from "./service.ts"

/** Cordis `symbols.tracker` shape (Service / reflect mixins). */
export type Tracker = {
  readonly property?: string
  readonly noShadow?: boolean
  readonly associate?: string
}

/**
 * Cordis `getTraceable`: when value has a tracker, return a use-site proxy so
 * `service.ctx` (or `tracker.property`) resolves to the accessing Context
 * (isolate / intercept / effects), not the definition-site bag.
 */
export const getTraceable = <T>(ctx: Context, value: T): T => {
  // Callable Services are functions — Predicate.isObject(fn) is false.
  if (value == null || (typeof value !== "object" && typeof value !== "function")) {
    return value
  }
  if (Object.hasOwn(value as object, symbols.shadow)) {
    return Object.getPrototypeOf(value) as T
  }
  const tracker = (value as any)[symbols.tracker] as Tracker | undefined
  if (tracker === undefined) {
    return value
  }
  // Always proxy (Cordis): use-site `ctx` + `symbols.original` unwrap.
  return createTraceable(ctx, value as object, tracker) as T
}

/**
 * Cordis `reflect.props[name]` — slot exists after `provide` (value may be undefined).
 */
const isProvidedName = (ctx: Context, name: string): boolean => {
  const tag = Plugin.service(name)
  const realm = EngineContext.realmFor(ctx.engineContext, name)
  const exit = Effect.runSync(Effect.exit(ctx.registry.get(tag, realm)))
  return Exit.isSuccess(exit)
}

const createTraceable = (ctx: Context, value: object, tracker: Tracker): object => {
  const defSite = currentDefSite() ?? ctx
  const useSite = ctx
  const proxy: object = new Proxy(value, {
    get(target, prop, receiver) {
      if (prop === symbols.original) {
        return target
      }
      if (prop === symbols.tracker) {
        return tracker
      }
      if (prop === symbols.caller) {
        return defSite
      }
      if (tracker.property !== undefined && prop === tracker.property) {
        return useSite
      }
      if (typeof prop === "symbol" || prop === "constructor") {
        return Reflect.get(target, prop, receiver)
      }

      // Cordis associate: `foo.bar` → `ctx['foo.bar']` when that service is provided.
      if (tracker.associate !== undefined && isProvidedName(useSite, `${tracker.associate}.${prop}`)) {
        return Reflect.get(useSite, `${tracker.associate}.${prop}`, useSite)
      }

      const desc = getPropertyDescriptor(target, prop)
      let inner: unknown
      if (desc !== undefined && "value" in desc) {
        inner = desc.value
      } else {
        inner = Reflect.get(target, prop, receiver)
      }

      const innerTracker = Predicate.isObject(inner) && inner !== null
        ? (inner as any)[symbols.tracker] as Tracker | undefined
        : undefined
      if (innerTracker !== undefined) {
        return createTraceable(useSite, inner as object, innerTracker)
      }
      if (!tracker.noShadow && Predicate.isFunction(inner)) {
        // Cordis createShadowMethod: run body with definition-site inject locate.
        const serviceDefCtx = (target as any)[tracker.property ?? "ctx"] as Context | undefined
        return (...args: Array<any>) => {
          const call = () => Reflect.apply(inner as (...a: Array<any>) => unknown, receiver, args)
          return serviceDefCtx !== undefined ? runWithDefSite(serviceDefCtx, call) : call()
        }
      }
      return inner
    },
    set(target, prop, value, receiver) {
      if (prop === symbols.original || prop === symbols.caller) {
        return false
      }
      if (tracker.property !== undefined && prop === tracker.property) {
        return false
      }
      if (typeof prop === "symbol") {
        return Reflect.set(target, prop, value, receiver)
      }
      if (tracker.associate !== undefined && isProvidedName(useSite, `${tracker.associate}.${prop}`)) {
        return Reflect.set(useSite, `${tracker.associate}.${prop}`, value, useSite)
      }
      return Reflect.set(target, prop, value, receiver)
    },
    apply(target, _thisArg, args) {
      return Reflect.apply(target as (...args: Array<any>) => unknown, proxy, args)
    }
  })
  return proxy
}

const getPropertyDescriptor = (
  target: object,
  prop: string | symbol
): PropertyDescriptor | undefined => {
  let proto: object | null = target
  while (proto !== null) {
    const desc = Reflect.getOwnPropertyDescriptor(proto, prop)
    if (desc !== undefined) {
      return desc
    }
    proto = Object.getPrototypeOf(proto)
  }
  return undefined
}
