import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { messageOf } from "./internal/error.ts"
import { layer } from "./Live.ts"
import type { PluginFactory } from "./Load.ts"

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

/** Load `plugin` from a package directory. Missing export means the package is not an Effect plugin. */
const readPlugin = Effect.fnUntraced(function*(dir: string) {
  const path = yield* Path.Path
  const file = yield* moduleFile(dir)
  const url = yield* path.toFileUrl(file).pipe(
    Effect.mapError((cause) => new PluginModuleError({ path: file, message: messageOf(cause) }))
  )
  const mod = yield* Effect.tryPromise({
    try: () => import(url.href),
    catch: (cause) => new PluginModuleError({ path: file, message: messageOf(cause) })
  })
  return Predicate.isObject(mod) && typeof mod.plugin === "function" ? mod.plugin as PluginFactory : undefined
})

export const loadPlugin = (dir: string) => readPlugin(dir).pipe(Effect.provide(layer))
