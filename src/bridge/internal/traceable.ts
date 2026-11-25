import { Predicate } from "effect"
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

const createTraceable = (ctx: Context, value: object, tracker: Tracker): object => {
  const proxy: object = new Proxy(value, {
    get(target, prop, receiver) {
      if (prop === symbols.original) {
        return target
      }
      if (prop === symbols.tracker) {
        return tracker
      }
      if (tracker.property !== undefined && prop === tracker.property) {
        return ctx
      }
      if (typeof prop === "symbol" || prop === "constructor") {
        return Reflect.get(target, prop, receiver)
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
        return createTraceable(ctx, inner as object, innerTracker)
      }
      if (!tracker.noShadow && Predicate.isFunction(inner)) {
        return (...args: Array<any>) => Reflect.apply(inner, receiver, args)
      }
      return inner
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
