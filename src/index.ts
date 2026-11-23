/**
 * Public surface — Effect-style module namespaces.
 *
 * ```ts
 * import { EngineContext, Instance, Plugin, Registry, ServiceConfig } from "effect-ts-cordis"
 *
 * const Database = Plugin.service<Db>("database")
 * const ctx = EngineContext.intercept(
 *   EngineContext.isolate(EngineContext.make(), "database"),
 *   "database",
 *   { timeout: 5 }
 * )
 * yield* Instance.use(AppLive, { context: ctx })
 * // inside a plugin body:
 * // const cfg = yield* ServiceConfig.ServiceConfig
 * // const fragment = yield* cfg.get("database")
 * yield* Registry.Registry
 * ```
 *
 * Inside this repo, import the modules directly (`../engine/Plugin.ts`), not this barrel.
 */
export * as EngineContext from "./engine/EngineContext.ts"
export * as Instance from "./engine/Instance.ts"
export * as Plugin from "./engine/Plugin.ts"
export * as Registry from "./engine/Registry.ts"
export * as ServiceConfig from "./engine/ServiceConfig.ts"
