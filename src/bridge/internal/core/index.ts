/**
 * Cordis facade Context assembly — split by concern under `core/`.
 */
export { eventFilter as filter } from "../utils.ts"
export { assemble } from "./assemble.ts"
export { from, make } from "./bootstrap.ts"
export { contextIntercept as intercept, contextIsolate as isolate, contextRoot as root } from "./types.ts"
export type { AssembleOptions, Context, ExtendMeta, MixinEntry } from "./types.ts"
import type { Context } from "./types.ts"

/** Cordis `Context.is` — duck-type assembled Context (no class hierarchy). */
export const is = (value: unknown): value is Context =>
  typeof value === "object"
  && value !== null
  && "fiber" in value
  && "registry" in value
  && "provide" in value
  && "effect" in value
