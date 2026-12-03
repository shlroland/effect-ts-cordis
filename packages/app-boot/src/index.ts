import { layer, loadProfile, readProfileLayers, readTomlProfile, resolvePackageDirs } from "@etsc/loader"
import { Effect, Exit, Schema, Scope } from "effect"
import { basename, join, resolve } from "node:path"

export class UnknownProfilePlugins extends Schema.TaggedError<UnknownProfilePlugins>()("UnknownProfilePlugins", {
  path: Schema.String,
  entries: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))
}) {
  override get message() {
    const plugins = this.entries.map(({ id, name }) => `${id} (${name})`).join(", ")
    return `${this.path}: cannot load plugins ${plugins}`
  }
}

/** Start a native profile. Closing the caller's Scope shuts down the application. */
export const boot = Effect.fnUntraced(function*(options: {
  readonly profileDir: string
  readonly installAnchor?: string
  readonly name?: string
  readonly format?: "toml" | "dsh"
}) {
  const dir = resolve(options.profileDir)
  const installAnchor = resolve(options.installAnchor ?? join(dir, "package.json"))
  const readProfile = options.format === "dsh" ? readProfileLayers : readTomlProfile
  const profile = yield* readProfile({ dir, installAnchor })
  const packageDirs = yield* resolvePackageDirs({ profileDir: dir, installAnchor })
  const parent = yield* Effect.scope

  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const scope = yield* Scope.fork(parent)
      return yield* restore(Effect.gen(function*() {
        const loaded = yield* loadProfile({ ...profile, packageDirs, name: options.name ?? basename(dir) })
        if (loaded.unknown.length > 0) {
          const path = join(dir, options.format === "dsh" ? "cordis.yml" : "profile.toml")
          return yield* new UnknownProfilePlugins({ path, entries: loaded.unknown })
        }
        return loaded
      })).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)
      )
    })
  )
}, Effect.provide(layer))
