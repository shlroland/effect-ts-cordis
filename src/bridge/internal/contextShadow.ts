/**
 * Cordis def-site / use-site pairing for inject locate during Service method calls.
 */
import type { Context } from "./core/types.ts"

/** Sync stack: Service method body runs with definition-site Context for inject locate. */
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

/** Locate fiber for inject: active def-site override, else ctx. */
export const locateFiberCtx = (ctx: Context): Context => currentDefSite() ?? ctx

/** @deprecated use runWithDefSite — kept for call sites that mark a Context wrapper */
export const withShadow = (useSite: Context, _defSite: Context): Context => useSite

export const shadowDefSite = (_ctx: Context): Context | undefined => currentDefSite()
