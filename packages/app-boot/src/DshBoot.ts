import { Cordis } from "@etsc/core"
import {
  layer,
  type LoadedProfile,
  loadProfile,
  readProfileLayers,
  resolveDshHome,
  resolvePackageDirs
} from "@etsc/loader"
import { Deferred, Effect, Option, Schema } from "effect"
import { basename, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { inStartupScope, type ProfileBootOptions, UnknownProfilePlugins } from "./Startup.ts"

export interface DshBootOptions extends ProfileBootOptions {
  readonly args?: ReadonlyArray<string>
  /** DSH home for patch lookup and expression resolution. Defaults to the launcher environment. */
  readonly dshHome?: string
  /** Patch paths, in the same order as repeated DSH `--patch` flags. */
  readonly overlayPaths?: ReadonlyArray<string>
  /** Application-specific services that must be available before publishing readiness. */
  readonly requiredServices?: ReadonlyArray<string>
}

export class DshStartupError extends Schema.TaggedError<DshStartupError>()("DshStartupError", {
  message: Schema.String
}) {}

/** A startup plugin requested exit before the profile became ready. */
export class DshStartupExit extends Schema.TaggedError<DshStartupExit>()("DshStartupExit", {
  code: Schema.Number
}) {}

// The SDK queries this package inventory after loader.await() resolves.
const activeEntries = Effect.fnUntraced(function*(loaded: LoadedProfile | undefined) {
  if (loaded === undefined) return []
  const entries = []
  for (const container of yield* loaded.launched.root.children) {
    const slot = loaded.mounts.get(container.name)
    if (slot?.dir === undefined) continue
    for (const plugin of yield* container.children) {
      if ((yield* plugin.status) === "Active") {
        entries.push({
          options: { name: slot.name },
          disabled: false,
          fiber: { state: Cordis.FiberState.ACTIVE },
          parent: { tree: { ctx: { baseUrl: pathToFileURL(join(slot.dir, "package.json")).href } } }
        })
      }
    }
  }
  return entries
})

/** Launch a DSH profile in the caller's scope and expose its requested exit code as an Effect. */
export const bootDsh = Effect.fnUntraced(function*(options: DshBootOptions) {
  const dir = resolve(options.profileDir)
  const installAnchor = resolve(options.installAnchor ?? join(dir, "package.json"))
  const home = resolveDshHome(options.dshHome)
  const overlayPaths = options.overlayPaths?.map((file) => resolve(file)) ?? []
  const profile = yield* readProfileLayers({ dir, installAnchor, home, overlayPaths })
  if (profile.skipped.length > 0) {
    return yield* new DshStartupError({
      message: profile.skipped.map(({ packageName, reason }) => `${packageName}: ${reason}`).join("\n")
    })
  }
  const profileContext = {
    name: options.name ?? basename(dir),
    dir,
    installAnchor,
    patchPath: join(dir, "cordis.patch.yml"),
    cwd: process.cwd(),
    home,
    startedBundles: profile.bundles,
    overlayPaths,
    telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED
  }
  const packageDirs = yield* resolvePackageDirs({ profileDir: dir, installAnchor })
  const args = Object.freeze([...(options.args ?? [])])
  const ready = yield* Deferred.make<void, DshStartupError>()
  const exit = yield* Deferred.make<number>()
  const awaitExit = Deferred.await(exit)
  const runtime = yield* Effect.context<never>()
  const runPromise = Effect.runPromiseWith(runtime)
  const runCallback = Effect.runCallbackWith(runtime)
  const runSync = Effect.runSyncWith(runtime)
  let loaded: LoadedProfile | undefined

  const hostServices = {
    cmdlineArgs: { get: () => args },
    appExit(code: number) {
      Deferred.doneUnsafe(exit, Effect.succeed(code))
    },
    appReady: {
      onReady(listener: () => void) {
        return runCallback(
          Deferred.await(ready).pipe(
            Effect.matchEffect({
              onFailure: () => Effect.void,
              onSuccess: () =>
                Effect.yieldNow.pipe(
                  Effect.andThen(Effect.sync(listener)),
                  Effect.catchCause((cause) => Effect.logError(cause))
                )
            })
          )
        )
      }
    },
    loader: {
      await: () => runPromise(Deferred.await(ready)),
      entries: () => runSync(activeEntries(loaded))
    }
  }

  const mount = Effect.gen(function*() {
    const profileLoad = yield* loadProfile({
      ...profile,
      packageDirs,
      profileContext,
      baseUrl: pathToFileURL(installAnchor).href,
      dshHome: profileContext.home,
      name: profileContext.name,
      hostServices
    })
    if (profileLoad.unknown.length > 0) {
      return yield* new UnknownProfilePlugins({ path: join(dir, "cordis.yml"), entries: profileLoad.unknown })
    }
    const failures = [
      ...profileLoad.failed.map(({ message }) => message),
      ...(options.requiredServices ?? [])
        .filter((service) => profileLoad.launched.cordis.get(service) === undefined)
        .map((service) => `Required service did not activate: ${service}`)
    ]
    if (failures.length > 0) return yield* new DshStartupError({ message: failures.join("\n") })
    return profileLoad
  })

  return yield* inStartupScope(
    Effect.gen(function*() {
      const profileLoad = yield* Effect.raceFirst(
        mount,
        awaitExit.pipe(Effect.flatMap((code) => new DshStartupExit({ code })))
      )
      const requestedExit = yield* Deferred.poll(exit)
      if (Option.isSome(requestedExit)) return yield* new DshStartupExit({ code: yield* requestedExit.value })
      loaded = profileLoad
      yield* Deferred.succeed(ready, undefined)
      return { ...profileLoad, awaitExit }
    }).pipe(Effect.ensuring(
      Deferred.fail(
        ready,
        new DshStartupError({ message: `DSH profile "${profileContext.name}" did not become ready` })
      )
    ))
  )
}, Effect.provide(layer))
