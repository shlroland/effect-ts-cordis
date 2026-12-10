import { Effect, Predicate } from "effect"
import { CheckReceiver } from "../../engine/Registry/internal/CheckReceiver.ts"
import { createShadowContext, shadowOf, unwrapShadow } from "./contextShadow.ts"
import type { Context } from "./core/types.ts"
import { symbols } from "./service.ts"
import { withProp } from "./utils.ts"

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
  // Cordis: a shadow Context unwraps to its use site.
  if (Object.hasOwn(value as object, symbols.shadow)) {
    return Object.getPrototypeOf(value) as T
  }
  const tracker = (value as any)[symbols.tracker] as Tracker | undefined
  if (tracker === undefined) {
    return value
  }
  return createTraceable(ctx, value as object, tracker) as T
}

export const withCheckContext = (context: () => Context) =>
  Effect.provideService(CheckReceiver, (value) => getTraceable(context(), value))

/**
 * Cordis `reflect.props[name]` — Registry slot or mixin projection.
 */
const isProvidedName = (ctx: Context, name: string): boolean => ctx.hasProvided(name)

/**
 * Cordis `createShadow`: rebind `tracker.property` (`ctx`) on the service receiver
 * to `useSite.extend({ [symbols.shadow]: defSite })`.
 */
const createShadow = (
  useSite: Context,
  target: object,
  property: string | undefined,
  receiver: object
): object => {
  if (property === undefined) {
    return receiver
  }
  const value = getPropertyDescriptor(target, property)?.value as Context | undefined
  if (value == null) {
    return receiver
  }
  const defSite = shadowOf(value) ?? value
  const shadowedCtx = createShadowContext(useSite, defSite)
  return new Proxy(receiver, {
    get(t, prop, r) {
      if (prop === property) {
        return shadowedCtx
      }
      return Reflect.get(t, prop, r)
    },
    set(t, prop, v, r) {
      if (prop === property) {
        return false
      }
      return Reflect.set(t, prop, v, r)
    }
  })
}

const createShadowMethod = (
  useSite: Context,
  value: (...args: Array<any>) => unknown,
  outer: object,
  shadow: object
) =>
  new Proxy(value, {
    apply(target, thisArg, args) {
      const receiver = thisArg === outer ? shadow : thisArg
      const result = Reflect.apply(target, receiver, args)
      return getTraceable(useSite, result)
    }
  })

const createTraceable = (ctx: Context, value: object, tracker: Tracker): object => {
  // Cordis: ctx may already be a use/def shadow pair.
  const defSite = shadowOf(ctx) ?? ctx
  const useSite = shadowOf(ctx) !== undefined ? unwrapShadow(ctx) : ctx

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
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop, receiver)
      }
      if (prop === "constructor") {
        return Reflect.get(target, prop, receiver)
      }

      // Cordis associate: `foo.bar` → `ctx['foo.bar']` (same def site as dotted access).
      if (tracker.associate !== undefined && isProvidedName(useSite, `${tracker.associate}.${prop}`)) {
        return Reflect.get(
          ctx,
          `${tracker.associate}.${prop}`,
          withProp(ctx as object, symbols.receiver, receiver)
        )
      }

      let shadow: object | undefined
      let inner: unknown
      const desc = getPropertyDescriptor(target, prop)
      if (desc !== undefined && "value" in desc) {
        inner = desc.value
      } else {
        shadow = createShadow(useSite, target, tracker.property, receiver)
        inner = Reflect.get(target, prop, shadow)
      }

      const innerTracker = (Predicate.isObject(inner) || Predicate.isFunction(inner))
          && inner !== null
        ? (inner as any)[symbols.tracker] as Tracker | undefined
        : undefined
      if (innerTracker !== undefined) {
        return createTraceable(useSite, inner as object, innerTracker)
      }
      if (!tracker.noShadow && Predicate.isFunction(inner)) {
        shadow ??= createShadow(useSite, target, tracker.property, receiver)
        return createShadowMethod(useSite, inner as (...a: Array<any>) => unknown, receiver, shadow)
      }
      return inner
    },
    set(target, prop, next, receiver) {
      if (prop === symbols.original || prop === symbols.caller) {
        return false
      }
      if (tracker.property !== undefined && prop === tracker.property) {
        return false
      }
      if (typeof prop === "symbol") {
        return Reflect.set(target, prop, next, receiver)
      }
      if (tracker.associate !== undefined && isProvidedName(useSite, `${tracker.associate}.${prop}`)) {
        return Reflect.set(
          ctx,
          `${tracker.associate}.${prop}`,
          next,
          withProp(ctx as object, symbols.receiver, receiver)
        )
      }
      const shadow = createShadow(useSite, target, tracker.property, receiver)
      return Reflect.set(target, prop, next, shadow)
    },
    apply(target, thisArg, args) {
      const receiver = tracker.noShadow
        ? proxy
        : createShadow(useSite, target, tracker.property, proxy)
      const invoke = (target as any)[symbols.invoke]
      if (Predicate.isFunction(invoke)) {
        return invoke.apply(receiver, args)
      }
      return Reflect.apply(target as (...a: Array<any>) => unknown, thisArg, args)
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
