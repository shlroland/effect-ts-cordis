import { Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { createRequire } from "node:module"
import { messageOf } from "./internal/error.ts"

/**
 * Directory of one bundle named in `dsh.profile.bundles`, or `undefined` when neither anchor has it.
 *
 * `installAnchor` is the absolute path of the installation `package.json`. The profile directory is the second anchor,
 * through its own `package.json`. The installation is first, so an in-box bundle comes from the same installation as
 * the running loader. The profile's `node_modules` is the fallback for everything else.
 *
 * Both anchors use Node's `node_modules` walk and look for a directory that contains `package.json`, instead of
 * resolving that path through `exports`. A package that does not export it would otherwise look missing.
 * `FileSystem.exists` follows the symlinks pnpm lays down.
 */
export const resolveBundleDir = Effect.fnUntraced(function*(
  packageName: string,
  installAnchor: string,
  profileDir: string
) {
  const path = yield* Path.Path
  for (const anchor of [installAnchor, path.join(profileDir, "package.json")]) {
    const found = yield* packageDirFromAnchor(anchor, packageName)
    if (Predicate.isNotUndefined(found)) {
      return found
    }
  }
  return undefined
})

const packageDirFromAnchor = Effect.fnUntraced(function*(anchor: string, packageName: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // `resolve.paths` returns null only for builtins, which no bundle name is.
  for (const searchPath of createRequire(anchor).resolve.paths(packageName) ?? []) {
    const candidate = path.join(searchPath, packageName)
    if (yield* fs.exists(path.join(candidate, "package.json"))) {
      return candidate
    }
  }
  return undefined
})

export class PackageResolveError extends Schema.TaggedError<PackageResolveError>()("PackageResolveError", {
  path: Schema.String,
  message: Schema.String
}) {}

const dependencyFields = ["dependencies", "peerDependencies", "optionalDependencies"] as const

const namesOf = (value: unknown): ReadonlyArray<string> => Predicate.isObject(value) ? Object.keys(value) : []

const dependencyNames = (manifest: { readonly [key: string]: unknown }): ReadonlyArray<string> =>
  dependencyFields.flatMap((field) => namesOf(manifest[field]))

const readPackageManifest = Effect.fnUntraced(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(
    Effect.mapError((cause) => new PackageResolveError({ path: file, message: messageOf(cause) }))
  )
  const parsed = yield* Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new PackageResolveError({ path: file, message: messageOf(cause) })
  })
  if (!Predicate.isObject(parsed)) {
    return yield* new PackageResolveError({ path: file, message: "package.json must hold an object" })
  }
  return parsed
})

/**
 * Package name to the directory that supplies it. The installation's dependency graph is recorded first, so a package
 * the installation can resolve keeps that directory. The profile's own dependencies then fill in packages the
 * installation does not supply. A declared dependency that is not installed is left out. This does not import the
 * package.
 */
const walkDependencies = Effect.fnUntraced(function*(anchor: string, dirs: Map<string, string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* readPackageManifest(anchor)
  const rootName = root.name
  if (Predicate.isString(rootName) && !dirs.has(rootName)) {
    dirs.set(rootName, path.dirname(anchor))
  }
  const queue = [{ anchor, manifest: root }]
  let index = 0
  while (index < queue.length) {
    const next = queue[index]
    index += 1
    if (Predicate.isUndefined(next)) {
      continue
    }
    for (const dep of dependencyNames(next.manifest)) {
      if (dirs.has(dep)) {
        continue
      }
      const dir = yield* packageDirFromAnchor(next.anchor, dep)
      if (Predicate.isUndefined(dir)) {
        continue
      }
      const manifestPath = path.join(dir, "package.json")
      const manifest = yield* readPackageManifest(manifestPath)
      const dependencyAnchor = yield* fs.lstat(dir).pipe(
        Effect.flatMap(({ type }) =>
          type === "SymbolicLink" ? fs.realPath(manifestPath) : Effect.succeed(manifestPath)
        ),
        Effect.mapError((cause) => new PackageResolveError({ path: manifestPath, message: messageOf(cause) }))
      )
      dirs.set(dep, dir)
      queue.push({ anchor: dependencyAnchor, manifest })
    }
  }
})

export const resolvePackageDirs = Effect.fnUntraced(function*(options: {
  readonly installAnchor: string
  readonly profileDir: string
}) {
  const path = yield* Path.Path
  const dirs = new Map<string, string>()
  yield* walkDependencies(options.installAnchor, dirs)
  yield* walkDependencies(path.join(options.profileDir, "package.json"), dirs)
  return dirs
})
