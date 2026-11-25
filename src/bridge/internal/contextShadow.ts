/**
 * Cordis def-site / use-site pairing (shadow Context).
 *
 * A shadow is `Object.create(useSite)` with own `[symbols.shadow] = defSite`:
 * - inject / service locate walks `defSite.fiber`
 * - intercept / isolate / effects follow `useSite` (the prototype)
 */
import type { Context } from "./core/types.ts"
import { symbols } from "./service.ts"

/** Sync stack fallback for call sites that still use runWithDefSite. */
let defSiteStack: Array<Context> = []

export const runWithDefSite = <A>(defSite: Context, fn: () => A): A => {
  defSiteStack.push(defSite)
  try {
    return fn()
  } finally {
    defSiteStack.pop()
  }
}

export const currentDefSite = (): Context | undefined =>
  defSiteStack.length > 0 ? defSiteStack[defSiteStack.length - 1] : undefined

/** Read Cordis `[symbols.shadow]` def-site from a Context (own prop only). */
export const shadowOf = (ctx: Context): Context | undefined => {
  const desc = Object.getOwnPropertyDescriptor(ctx, symbols.shadow)
  return desc?.value as Context | undefined
}

/**
 * Cordis `useSite.extend({ [symbols.shadow]: defSite })` —
 * prototype = useSite, own shadow = defSite.
 */
export const createShadowContext = (useSite: Context, defSite: Context): Context => {
  const shadow = Object.create(useSite) as Context
  Object.defineProperty(shadow, symbols.shadow, {
    value: defSite,
    writable: false,
    enumerable: false,
    configurable: true
  })
  return shadow
}

/** Cordis `getTraceable(ctx, ctx)` — unwrap a shadow to its use site. */
export const unwrapShadow = (ctx: Context): Context => {
  if (Object.hasOwn(ctx, symbols.shadow)) {
    return Object.getPrototypeOf(ctx) as Context
  }
  return ctx
}

/**
 * Locate fiber for inject: shadow def-site → stack override → ctx.
 */
export const locateFiberCtx = (ctx: Context): Context => {
  const shadowed = shadowOf(ctx)
  if (shadowed !== undefined) {
    return shadowed
  }
  return currentDefSite() ?? ctx
}

/** @deprecated prefer createShadowContext */
export const withShadow = (useSite: Context, defSite: Context): Context => createShadowContext(useSite, defSite)

export const shadowDefSite = (ctx: Context): Context | undefined => shadowOf(ctx) ?? currentDefSite()
