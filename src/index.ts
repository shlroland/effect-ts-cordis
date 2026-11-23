/**
 * Public surface — Effect-style module namespaces.
 *
 * ```ts
 * import { EngineContext, Instance, Plugin, Registry } from "effect-ts-cordis"
 *
 * const Database = Plugin.service<Db>("database")
 * const ctx = EngineContext.isolate(EngineContext.make(), "database")
 * yield* Instance.use(AppLive, { context: ctx })
 * yield* Registry.Registry
 * ```
 *
 * Inside this repo, import the modules directly (`../engine/Plugin.ts`), not this barrel.
 */
export * as EngineContext from "./engine/EngineContext.ts"
export * as Instance from "./engine/Instance.ts"
export * as Plugin from "./engine/Plugin.ts"
export * as Registry from "./engine/Registry.ts"
