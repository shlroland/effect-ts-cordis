import type { Cordis } from "@etsc/core"
import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { createRequire } from "node:module"
import { join } from "node:path"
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

const subpathFile = (dir: string, specifier: string) =>
  Effect.try({
    try: () =>
      typeof Bun === "undefined"
        ? createRequire(join(dir, "package.json")).resolve(specifier)
        : Bun.resolveSync(specifier, dir),
    catch: (cause) => new PluginModuleError({ path: join(dir, "package.json"), message: messageOf(cause) })
  })

/**
 * What a package exports. `plugin` is an Effect factory. `apply` is a DSH component, `apply(ctx, config)`, which the
 * Cordis facade runs.
 */
export type PluginExport =
  | { readonly _tag: "Factory"; readonly factory: PluginFactory }
  | { readonly _tag: "Component"; readonly component: Cordis.CordisComponent }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Predicate.isFunction(value)

/** A function, a class, or an object with `apply`. The same shapes DSH's registry accepts. */
const componentFrom = (value: unknown): Cordis.CordisComponent | undefined => {
  if (Predicate.isFunction(value)) return value as Cordis.CordisComponent
  if (isRecord(value) && Predicate.isFunction(value.apply)) return value as unknown as Cordis.CordisComponent
  return undefined
}

/**
 * DSH `Loader.unwrapExports`: the default export is the plugin, including the `__esModule` interop shape.
 * A module namespace with no default stays the namespace.
 */
const unwrapExports = (exports: object): unknown => {
  const takeDefault = (value: unknown): unknown => {
    if (!isRecord(value)) return value
    return value.default == null ? value : value.default
  }
  const once = takeDefault(exports)
  return isRecord(once) && once.__esModule === true ? takeDefault(once) : once
}

/**
 * Load the plugin export from a package directory through the ModuleCache, so a reload after `invalidate` gets the new
 * code. A package with neither export is not a plugin.
 *
 * An Effect package exports `plugin`. A DSH package exports `apply`, or a default that is a class, a function, or an
 * `{ apply }` object. A named class with no default is not a plugin, as in DSH.
 */
const readPlugin = Effect.fnUntraced(function*(dir: string, specifier?: string) {
  const file = yield* specifier === undefined ? moduleFile(dir) : subpathFile(dir, specifier)
  const cache = yield* ModuleCache
  const mod = yield* cache.load(file).pipe(
    Effect.mapError((cause) => new PluginModuleError({ path: file, message: cause.message }))
  )
  if (Predicate.isFunction(mod)) {
    return { _tag: "Component", component: mod as Cordis.CordisComponent } as const
  }
  if (!Predicate.isObject(mod)) return undefined
  if (typeof mod.plugin === "function") return { _tag: "Factory", factory: mod.plugin as PluginFactory } as const
  const component = componentFrom(unwrapExports(mod)) ?? componentFrom(mod)
  return component === undefined ? undefined : { _tag: "Component", component } as const
})

export const loadPlugin = (dir: string, specifier?: string) => readPlugin(dir, specifier).pipe(Effect.provide(layer))
