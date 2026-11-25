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
  if (!Predicate.isObject(value) || value === null) {
    return value
  }
  if (Object.hasOwn(value, symbols.shadow)) {
    return Object.getPrototypeOf(value) as T
  }
  const tracker = (value as any)[symbols.tracker] as Tracker | undefined
  if (tracker === undefined) {
    return value
  }
  return createTraceable(ctx, value, tracker) as T
}

const createTraceable = (ctx: Context, value: object, tracker: Tracker): object =>
  new Proxy(value, {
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
    }
  })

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
