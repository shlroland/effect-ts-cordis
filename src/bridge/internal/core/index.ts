/**
 * Cordis facade Context assembly — split by concern under `core/`.
 */
export { assemble } from "./assemble.ts"
export { from, make } from "./bootstrap.ts"
export type { AssembleOptions, Context, ExtendMeta, MixinEntry } from "./types.ts"
