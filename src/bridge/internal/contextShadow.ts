/**
 * Cordis def-site / use-site pairing (shadow Context).
 *
 * A shadow is `Object.create(useSite)` with own `[symbols.shadow] = defSite`:
 * - inject / service locate walks `defSite.fiber`
 * - intercept / isolate / effects follow `useSite` (the prototype)
 */
import type { Context } from "./core/types.ts"
import { symbols } from "./service.ts"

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

/** Locate the definition-site Context for inject checks. */
export const locateFiberCtx = (ctx: Context): Context => shadowOf(ctx) ?? ctx
