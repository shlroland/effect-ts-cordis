import { Effect, Schema } from "effect"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { type Patch, type PatchFileError, readPatchFile } from "./Patch.ts"

const PatchPath = Schema.Union([Schema.String, Schema.Array(Schema.String)])

const ManifestSchema = Schema.Struct({
  dsh: Schema.optionalKey(Schema.Struct({
    profile: Schema.optionalKey(Schema.Struct({
      bundles: Schema.optionalKey(Schema.Array(Schema.String))
    })),
    bundle: Schema.optionalKey(Schema.Struct({
      patch: Schema.optionalKey(PatchPath)
    }))
  }))
})

export class ManifestError extends Schema.TaggedError<ManifestError>()("ManifestError", {
  path: Schema.String,
  message: Schema.String
}) {}

export type SkippedBundle = {
  readonly _tag: "SkippedBundle"
  readonly packageName: string
  readonly reason: string
}

export interface ProfileLayers {
  readonly layers: ReadonlyArray<ReadonlyArray<Patch>>
  readonly skipped: ReadonlyArray<SkippedBundle>
}

const USER_PATCH = "cordis.patch.yml"

const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

const patchFiles = (patch: string | ReadonlyArray<string>) => typeof patch === "string" ? [patch] : patch

const readManifest = Effect.fnUntraced(function*(path: string) {
  const text = yield* Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: (cause) => new ManifestError({ path, message: messageOf(cause) })
  })
  const parsed = yield* Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new ManifestError({ path, message: messageOf(cause) })
  })
  return yield* Schema.decodeUnknownEffect(ManifestSchema)(parsed).pipe(
    Effect.mapError((cause) => new ManifestError({ path, message: messageOf(cause) }))
  )
})

const readBundleLayer = (
  packageName: string,
  packageDir: string
) =>
  Effect.gen(function*() {
    const manifestPath = join(packageDir, "package.json")
    const manifest = yield* readManifest(manifestPath).pipe(
      Effect.mapError((error) => ({ packageName, reason: error.message }))
    )
    const patch = manifest.dsh?.bundle?.patch
    if (patch === undefined) {
      return yield* Effect.fail({
        packageName,
        reason: `${packageName} declares no dsh.bundle.patch`
      })
    }
    const layers: Array<ReadonlyArray<Patch>> = []
    for (const file of patchFiles(patch)) {
      const patches = yield* readPatchFile(join(packageDir, file)).pipe(
        Effect.mapError((error) => ({ packageName, reason: error.message }))
      )
      layers.push(patches)
    }
    return layers
  })

export const readProfileLayers = Effect.fnUntraced(function*(options: {
  readonly dir: string
  readonly resolveBundle: (packageName: string) => string | undefined
}): Effect.fn.Return<ProfileLayers, ManifestError | PatchFileError> {
  const manifest = yield* readManifest(join(options.dir, "package.json"))
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const layers: Array<ReadonlyArray<Patch>> = []
  const skipped: Array<SkippedBundle> = []

  for (const packageName of bundles) {
    const packageDir = options.resolveBundle(packageName)
    if (packageDir === undefined) {
      skipped.push({
        _tag: "SkippedBundle",
        packageName,
        reason: `cannot resolve ${packageName}`
      })
      continue
    }
    const bundle = yield* readBundleLayer(packageName, packageDir).pipe(
      Effect.match({
        onFailure: (failure) => failure,
        onSuccess: (bundleLayers) => bundleLayers
      })
    )
    if (Array.isArray(bundle)) {
      for (const layer of bundle) {
        layers.push(layer)
      }
      continue
    }
    skipped.push({ _tag: "SkippedBundle", ...bundle })
  }

  const userPatch = join(options.dir, USER_PATCH)
  if (existsSync(userPatch)) {
    layers.push(yield* readPatchFile(userPatch))
  }
  return { layers, skipped }
})
