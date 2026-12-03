import { Effect, FileSystem, Path, Schema } from "effect"
import { parse } from "smol-toml"
import { messageOf } from "./internal/error.ts"
import type { ProfileLayers } from "./Manifest.ts"
import type { Patch } from "./Patch.ts"
import { resolveBundleDir } from "./Resolve.ts"

const hasExpressionKey = (value: Schema.Json): boolean => {
  if (value === null || typeof value !== "object") return false
  return Object.hasOwn(value, "__jsExpr") || Object.values(value).some(hasExpressionKey)
}

const pluginSettings = {
  id: Schema.NonEmptyString,
  disabled: Schema.optionalKey(Schema.Boolean),
  config: Schema.optionalKey(Schema.JsonObject.check(Schema.makeFilter(
    (config) => !hasExpressionKey(config) || "__jsExpr is reserved for Cordis YAML"
  )))
}

const layerFields = {
  plugins: Schema.optionalKey(Schema.Array(Schema.Struct({
    ...pluginSettings,
    name: Schema.NonEmptyString,
    inject: Schema.optionalKey(Schema.Array(Schema.NonEmptyString))
  }))),
  overrides: Schema.optionalKey(Schema.Array(Schema.Struct(pluginSettings)))
}

const Bundle = Schema.Struct(layerFields)
const Profile = Schema.Struct({
  ...layerFields,
  bundles: Schema.optionalKey(Schema.Array(Schema.NonEmptyString))
})

export class TomlProfileError extends Schema.TaggedError<TomlProfileError>()("TomlProfileError", {
  path: Schema.String,
  message: Schema.String
}) {}

const readToml = Effect.fnUntraced(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(path).pipe(
    Effect.mapError((cause) => new TomlProfileError({ path, message: messageOf(cause) }))
  )
  return yield* Effect.try({
    try: () => parse(text, { integersAsBigInt: "asNeeded" }),
    catch: (cause) => new TomlProfileError({ path, message: messageOf(cause) })
  })
})

const appendLayer = Effect.fnUntraced(function*(
  path: string,
  config: typeof Bundle.Type,
  ids: Set<string>,
  layers: Array<ReadonlyArray<Patch>>
) {
  const plugins = config.plugins ?? []
  const overrides = config.overrides ?? []
  for (const plugin of plugins) {
    if (ids.has(plugin.id)) {
      return yield* new TomlProfileError({ path, message: `duplicate plugin id ${plugin.id}` })
    }
    ids.add(plugin.id)
  }
  for (const override of overrides) {
    if (!ids.has(override.id)) {
      return yield* new TomlProfileError({ path, message: `override refers to unknown plugin id ${override.id}` })
    }
  }
  if (plugins.length > 0 || overrides.length > 0) {
    layers.push([
      { _tag: "insert", insert: plugins },
      ...overrides.map((override) => ({ ...override, _tag: "override" as const }))
    ])
  }
})

/** Resolve the ordered bundle layers in `profile.toml`, followed by the profile's own entries and overrides. */
export const readTomlProfile = Effect.fnUntraced(function*(options: {
  readonly dir: string
  readonly installAnchor?: string
  readonly resolveBundle?: (packageName: string) => string | undefined
}): Effect.fn.Return<ProfileLayers, TomlProfileError, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path
  const profileFile = path.join(options.dir, "profile.toml")
  const installAnchor = options.installAnchor ?? path.join(options.dir, "package.json")
  const profile = yield* Schema.decodeUnknownEffect(Profile)(yield* readToml(profileFile), {
    onExcessProperty: "error"
  }).pipe(Effect.mapError((cause) => new TomlProfileError({ path: profileFile, message: messageOf(cause) })))

  const watched = [profileFile]
  const ids = new Set<string>()
  const layers: Array<ReadonlyArray<Patch>> = []
  for (const packageName of profile.bundles ?? []) {
    const packageDir = options.resolveBundle === undefined
      ? yield* resolveBundleDir(packageName, installAnchor, options.dir).pipe(
        Effect.mapError((cause) => new TomlProfileError({ path: profileFile, message: messageOf(cause) }))
      )
      : options.resolveBundle(packageName)
    if (packageDir === undefined) {
      return yield* new TomlProfileError({ path: profileFile, message: `cannot resolve bundle ${packageName}` })
    }
    const bundleFile = path.join(packageDir, "bundle.toml")
    const bundle = yield* Schema.decodeUnknownEffect(Bundle)(yield* readToml(bundleFile), {
      onExcessProperty: "error"
    }).pipe(Effect.mapError((cause) => new TomlProfileError({ path: bundleFile, message: messageOf(cause) })))
    yield* appendLayer(bundleFile, bundle, ids, layers)
    watched.push(bundleFile)
  }
  yield* appendLayer(profileFile, profile, ids, layers)
  return { base: [], layers, skipped: [], watched }
})
