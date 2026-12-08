import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { messageOf } from "./internal/error.ts"
import { type Entry, type Patch, type PatchFileError, readEntryFile, readPatchFile } from "./Patch.ts"
import { resolveBundleDir } from "./Resolve.ts"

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
  /** Entries to mount before applying configuration layers. */
  readonly base: ReadonlyArray<Entry>
  readonly layers: ReadonlyArray<ReadonlyArray<Patch>>
  readonly skipped: ReadonlyArray<SkippedBundle>
  /** Absolute paths `watchProfile` subscribes to: the profile files plus each bundle patch that exists. */
  readonly watched: ReadonlyArray<string>
}

const BASE_CONFIG = "cordis.yml"
const USER_PATCH = "cordis.patch.yml"

const patchFiles = (patch: string | ReadonlyArray<string>) => Predicate.isString(patch) ? [patch] : patch

const readManifest = Effect.fnUntraced(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(path).pipe(
    Effect.mapError((cause) => new ManifestError({ path, message: messageOf(cause) }))
  )
  const parsed = yield* Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new ManifestError({ path, message: messageOf(cause) })
  })
  return yield* Schema.decodeUnknownEffect(ManifestSchema)(parsed).pipe(
    Effect.mapError((cause) => new ManifestError({ path, message: messageOf(cause) }))
  )
})

type BundleLayers = {
  readonly layers: ReadonlyArray<ReadonlyArray<Patch>>
  readonly patchFiles: ReadonlyArray<string>
}

type BundleFailure = {
  readonly packageName: string
  readonly reason: string
  readonly patchFiles: ReadonlyArray<string>
}

const readBundleLayer = (
  packageName: string,
  packageDir: string
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const manifestPath = path.join(packageDir, "package.json")
    const manifest = yield* readManifest(manifestPath).pipe(
      Effect.mapError((error): BundleFailure => ({ packageName, reason: error.message, patchFiles: [] }))
    )
    const patch = manifest.dsh?.bundle?.patch
    if (Predicate.isUndefined(patch)) {
      return yield* Effect.fail<BundleFailure>({
        packageName,
        reason: `${packageName} declares no dsh.bundle.patch`,
        patchFiles: []
      })
    }
    const patchFilesFound: Array<string> = []
    const layers: Array<ReadonlyArray<Patch>> = []
    for (const file of patchFiles(patch)) {
      const absolute = path.join(packageDir, file)
      const patches = yield* readPatchFile(absolute).pipe(
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.gen(function*() {
              const exists = yield* fs.exists(absolute).pipe(Effect.orElseSucceed(() => false))
              if (exists) {
                patchFilesFound.push(absolute)
              }
              return yield* Effect.fail<BundleFailure>({
                packageName,
                reason: error.message,
                patchFiles: patchFilesFound
              })
            }),
          onSuccess: (parsed) =>
            Effect.sync(() => {
              patchFilesFound.push(absolute)
              return parsed
            })
        })
      )
      layers.push(patches)
    }
    return { layers, patchFiles: patchFilesFound } satisfies BundleLayers
  })

export const readProfileLayers = Effect.fnUntraced(function*(options: {
  readonly dir: string
  /** Absolute path of the installation `package.json`. Used when `resolveBundle` is omitted. */
  readonly installAnchor?: string
  /** Load this DSH home's optional patch after the profile's own patch. */
  readonly home?: string
  /** Required patch files, applied in the order supplied after the home patch. */
  readonly overlayPaths?: ReadonlyArray<string>
  /**
   * Maps a bundle name to its directory. When set, `installAnchor` is not consulted, so a fixture can point at a
   * package that is not installed under `node_modules`.
   */
  readonly resolveBundle?: (packageName: string) => string | undefined
}): Effect.fn.Return<
  ProfileLayers & { readonly bundles: ReadonlyArray<string> },
  ManifestError | PatchFileError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const manifest = yield* readManifest(path.join(options.dir, "package.json"))
  const baseFile = path.join(options.dir, BASE_CONFIG)
  const baseExists = yield* fs.exists(baseFile).pipe(
    Effect.mapError((cause) => new ManifestError({ path: baseFile, message: messageOf(cause) }))
  )
  const base = baseExists ? yield* readEntryFile(baseFile) : []
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const layers: Array<ReadonlyArray<Patch>> = []
  const skipped: Array<SkippedBundle> = []
  const watched: Array<string> = [path.join(options.dir, "package.json")]
  if (baseExists) {
    watched.push(baseFile)
  }
  const installAnchor = options.installAnchor
  const resolveBundle = options.resolveBundle

  if (Predicate.isUndefined(resolveBundle) && Predicate.isUndefined(installAnchor) && bundles.length > 0) {
    return yield* new ManifestError({
      path: path.join(options.dir, "package.json"),
      message: "pass installAnchor or resolveBundle to resolve profile bundles"
    })
  }

  for (const packageName of bundles) {
    const packageDir = Predicate.isNotUndefined(resolveBundle)
      ? resolveBundle(packageName)
      : Predicate.isUndefined(installAnchor)
      ? undefined
      : yield* resolveBundleDir(packageName, installAnchor, options.dir).pipe(
        Effect.mapError((cause) => new ManifestError({ path: installAnchor, message: messageOf(cause) }))
      )
    if (Predicate.isUndefined(packageDir)) {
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
    for (const file of bundle.patchFiles) {
      if (!watched.includes(file)) {
        watched.push(file)
      }
    }
    if ("layers" in bundle) {
      for (const layer of bundle.layers) {
        layers.push(layer)
      }
      continue
    }
    skipped.push({ _tag: "SkippedBundle", packageName: bundle.packageName, reason: bundle.reason })
  }

  const patchDirs = new Set([path.resolve(options.dir), path.resolve(options.home ?? options.dir)])
  for (const dir of patchDirs) {
    const userPatch = path.join(dir, USER_PATCH)
    const exists = yield* fs.exists(userPatch).pipe(
      Effect.mapError((cause) => new ManifestError({ path: userPatch, message: messageOf(cause) }))
    )
    if (!exists) continue
    if (!watched.includes(userPatch)) watched.push(userPatch)
    layers.push(yield* readPatchFile(userPatch))
  }
  for (const file of options.overlayPaths ?? []) {
    const absolute = path.resolve(file)
    layers.push(yield* readPatchFile(absolute))
    if (!watched.includes(absolute)) watched.push(absolute)
  }
  return { base, bundles, layers, skipped, watched }
})
