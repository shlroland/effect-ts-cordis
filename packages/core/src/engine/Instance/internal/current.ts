import { Context } from "effect"
import type { Instance } from "./lifecycle.ts"

/**
 * Ambient Instance while a Plugin node runs under supervise/load.
 * Optional for native plugins; Cordis facade uses it for childCtx (`extend({ fiber })`).
 */
export const Current: Context.Service<Instance, Instance> = Context.Service(
  "effect-ts-cordis/Instance/Current"
)
