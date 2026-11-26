/**
 * Cordis facade Context assembly — split by concern under `core/`.
 */
export { eventFilter as filter } from "../utils.ts"
export { assemble } from "./assemble.ts"
export { from, is, make } from "./bootstrap.ts"
export { contextIntercept as intercept, contextIsolate as isolate, contextRoot as root } from "./types.ts"
export type { AssembleOptions, Context, ExtendMeta, MixinEntry } from "./types.ts"
