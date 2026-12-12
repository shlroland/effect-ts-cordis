/**
 * Public surface — Effect-style module namespaces.
 *
 * ```ts
 * import { App, MountSettings, Events, Instance, Plugin, Registry, ServiceConfig } from "@etsc/core"
 *
 * const Database = Plugin.service("database")<Db>()
 * const settings = MountSettings.intercept(
 *   MountSettings.isolate(MountSettings.make(), "database"),
 *   "database",
 *   { timeout: 5 }
 * )
 * const { root, registry } = yield* App.launch(AppLive, { name: "demo", settings })
 * // inside a plugin body:
 * // const cfg = yield* ServiceConfig.ServiceConfig
 * // const fragment = yield* cfg.get("database")
 * // const ev = yield* Events.Events
 * ```
 *
 * Inside this repo, import the modules directly (`../engine/Plugin.ts`), not this barrel.
 */
export * as Cordis from "./bridge/index.ts"
export * as Events from "./engine/Events.ts"
export * as Instance from "./engine/Instance.ts"
export * as Logger from "./engine/Logger.ts"
export * as MountSettings from "./engine/MountSettings.ts"
export * as Plugin from "./engine/Plugin.ts"
export * as Registry from "./engine/Registry.ts"
export * as ServiceConfig from "./engine/ServiceConfig.ts"
export * as App from "./runtime/App.ts"
