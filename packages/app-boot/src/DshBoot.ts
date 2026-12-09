import { Cordis } from "@etsc/core"
import { layer, loadProfile, readProfileLayers, resolveDshHome, resolvePackageDirs } from "@etsc/loader"
import { Deferred, Effect, Option, Schema } from "effect"
import { createRequire } from "node:module"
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
  /** Mount the official Loader for consumers that create runtime entry trees. */
  readonly useDshLoader?: boolean
  readonly catalog?: Parameters<typeof loadProfile>[0]["catalog"]
}

export class DshStartupError extends Schema.TaggedError<DshStartupError>()("DshStartupError", {
  message: Schema.String
}) {}

/** A startup plugin requested exit before the profile became ready. */
export class DshStartupExit extends Schema.TaggedError<DshStartupExit>()("DshStartupExit", {
  code: Schema.Number
}) {}

const mountDshLoader = (
  cordis: Cordis.Context,
  installAnchor: string,
  entries: () => ReadonlyArray<Cordis.CordisEntry>,
  waitForReady: () => Promise<void>
) =>
  Effect.tryPromise({
    try: async () => {
      const module = createRequire(installAnchor).resolve("@deepseek-ai/cordis-plugin-loader")
      const { Group, Loader } = await import(pathToFileURL(module).href)
      class ProfileLoader extends Loader {
        constructor(context: Cordis.Context) {
          super(context, { baseUrl: context.baseUrl })
          this.builtins.group = Group
        }
        [Cordis.Service.check]() {
          // The upstream check reads Cordis fiber provisions. ETSC resolves the same intercept from its registry.
          const resolveIntercept = Reflect.get(Cordis.Service.prototype, Cordis.Service.resolveIntercept)
          return !resolveIntercept.call(this).await || this.getTasks().length === 0
        }
        *entries() {
          yield* entries()
          yield* super.entries()
        }
        async await() {
          await waitForReady()
          await super.await()
        }
      }
      await cordis.plugin(ProfileLoader).await()
    },
    catch: (error) => new DshStartupError({ message: `Could not mount the DSH Loader: ${String(error)}` })
  })

/** Launch a DSH profile in the caller's scope and expose its requested exit code as an Effect. */
export const bootDsh = Effect.fnUntraced(function*(options: DshBootOptions) {
  const dir = resolve(options.profileDir)
  const installAnchor = resolve(options.installAnchor ?? join(dir, "package.json"))
  const home = resolveDshHome(options.dshHome)
  const overlayPaths = options.overlayPaths?.map((file) => resolve(file)) ?? []
  const profile = yield* readProfileLayers({ dir, installAnchor, home, overlayPaths })
  if (profile.skipped.length > 0) {
    const skipped = profile.skipped.map(({ packageName, reason }) => `${packageName}: ${reason}`).join("\n")
    return yield* new DshStartupError({
      message: `Could not load all DSH bundles using ${installAnchor}\n${skipped}`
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
  const waitForReady = () => runPromise(Deferred.await(ready))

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
    }
  }

  const mount = Effect.gen(function*() {
    const profileLoad = yield* loadProfile({
      ...profile,
      ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
      packageDirs,
      profileContext,
      baseUrl: pathToFileURL(installAnchor).href,
      dshHome: profileContext.home,
      name: profileContext.name,
      ...(options.useDshLoader === true ?
        {
          hostServices,
          prepareHost: (cordis, entries) => mountDshLoader(cordis, installAnchor, entries, waitForReady)
        } :
        { hostServices: (entries) => ({ ...hostServices, loader: { await: waitForReady, entries } }) })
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
