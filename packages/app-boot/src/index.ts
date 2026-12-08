import { layer, loadProfile, readTomlProfile, resolvePackageDirs } from "@etsc/loader"
import { Effect } from "effect"
import { basename, join, resolve } from "node:path"
import { bootDsh, type DshBootOptions } from "./DshBoot.ts"
import { inStartupScope, type ProfileBootOptions, UnknownProfilePlugins } from "./Startup.ts"

export { bootDsh, type DshBootOptions, DshStartupError, DshStartupExit } from "./DshBoot.ts"
export { UnknownProfilePlugins } from "./Startup.ts"

const bootToml = Effect.fnUntraced(function*(options: ProfileBootOptions) {
  const dir = resolve(options.profileDir)
  const installAnchor = resolve(options.installAnchor ?? join(dir, "package.json"))
  const profile = yield* readTomlProfile({ dir, installAnchor })
  const packageDirs = yield* resolvePackageDirs({ profileDir: dir, installAnchor })

  return yield* inStartupScope(Effect.gen(function*() {
    const loaded = yield* loadProfile({ ...profile, packageDirs, name: options.name ?? basename(dir) })
    if (loaded.unknown.length > 0) {
      return yield* new UnknownProfilePlugins({ path: join(dir, "profile.toml"), entries: loaded.unknown })
    }
    return loaded
  }))
}, Effect.provide(layer))

/** Launch a profile. Closing the caller's scope shuts down the application. */
export const boot = Effect.fnUntraced(function*(
  options: (ProfileBootOptions & { readonly format?: "toml" }) | (DshBootOptions & { readonly format: "dsh" })
) {
  if (options.format === "dsh") return yield* bootDsh(options)
  return yield* bootToml(options)
})
