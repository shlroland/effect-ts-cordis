import type { Cordis } from "@etsc/core"
import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { messageOf } from "./internal/error.ts"
import { layer } from "./Live.ts"
import type { PluginFactory } from "./Load.ts"
import { ModuleCache } from "./ModuleCache.ts"

export class PluginModuleError extends Schema.TaggedError<PluginModuleError>()("PluginModuleError", {
  path: Schema.String,
  message: Schema.String
}) {}

const moduleFile = Effect.fnUntraced(function*(dir: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const manifestPath = path.join(dir, "package.json")
  const manifestExists = yield* fs.exists(manifestPath).pipe(
    Effect.mapError((cause) => new PluginModuleError({ path: manifestPath, message: messageOf(cause) }))
  )
  if (!manifestExists) {
    return path.join(dir, "index.ts")
  }
  const text = yield* fs.readFileString(manifestPath).pipe(
    Effect.mapError((cause) => new PluginModuleError({ path: manifestPath, message: messageOf(cause) }))
  )
  const parsed = yield* Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new PluginModuleError({ path: manifestPath, message: messageOf(cause) })
  })
  const main = Predicate.isObject(parsed) && Predicate.isString(parsed.main) ? parsed.main : "./index.ts"
  return path.isAbsolute(main) ? main : path.join(dir, main)
})

/**
 * What a package exports. `plugin` is an Effect factory. `apply` is a DSH component, `apply(ctx, config)`, which the
 * Cordis facade runs.
 */
export type PluginExport =
  | { readonly _tag: "Factory"; readonly factory: PluginFactory }
  | { readonly _tag: "Component"; readonly component: Cordis.CordisComponent }

/**
 * Load the plugin export from a package directory through the ModuleCache, so a reload after `invalidate` gets the new
 * code. A package with neither export is not a plugin.
 */
const readPlugin = Effect.fnUntraced(function*(dir: string) {
  const file = yield* moduleFile(dir)
  const cache = yield* ModuleCache
  const mod = yield* cache.load(file).pipe(
    Effect.mapError((cause) => new PluginModuleError({ path: file, message: cause.message }))
  )
  if (!Predicate.isObject(mod)) return undefined
  if (typeof mod.plugin === "function") return { _tag: "Factory", factory: mod.plugin as PluginFactory } as const
  if (typeof mod.apply === "function") {
    // Passed as is. The facade constructs a `function` declaration with `new`, as DSH does, and drops its return value.
    return { _tag: "Component", component: mod.apply as Cordis.CordisComponent } as const
  }
  return undefined
})

export const loadPlugin = (dir: string) => readPlugin(dir).pipe(Effect.provide(layer))
