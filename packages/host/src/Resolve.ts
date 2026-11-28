import { Effect, FileSystem, Path, Predicate } from "effect"
import { createRequire } from "node:module"

/**
 * Directory of one bundle named in `dsh.profile.bundles`, or `undefined` when neither anchor has it.
 *
 * `installAnchor` is the absolute path of the installation `package.json`. The profile directory is the second anchor,
 * through its own `package.json`. The installation is first, so an in-box bundle comes from the same installation as
 * the running host. The profile's `node_modules` is the fallback for everything else.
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
