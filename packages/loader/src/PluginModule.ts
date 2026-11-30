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
 * Load `plugin` from a package directory through the ModuleCache, so a reload after `invalidate` gets the new code.
 * A missing export means the package is not an Effect plugin.
 */
const readPlugin = Effect.fnUntraced(function*(dir: string) {
  const file = yield* moduleFile(dir)
  const cache = yield* ModuleCache
  const mod = yield* cache.load(file).pipe(
    Effect.mapError((cause) => new PluginModuleError({ path: file, message: cause.message }))
  )
  return Predicate.isObject(mod) && typeof mod.plugin === "function" ? mod.plugin as PluginFactory : undefined
})

export const loadPlugin = (dir: string) => readPlugin(dir).pipe(Effect.provide(layer))
