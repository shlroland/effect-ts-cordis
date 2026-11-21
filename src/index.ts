/**
 * Public surface — Effect-style module namespaces.
 *
 * ```ts
 * import { Instance, Plugin, Registry } from "effect-ts-cordis"
 *
 * const Database = Plugin.service<Db>("database")
 * yield* Instance.use(AppLive)
 * yield* Registry.Registry
 * ```
 *
 * Inside this repo, import the modules directly (`../engine/Plugin.ts`), not this barrel.
 */
export * as Instance from "./engine/Instance.ts"
export * as Plugin from "./engine/Plugin.ts"
export * as Registry from "./engine/Registry.ts"
