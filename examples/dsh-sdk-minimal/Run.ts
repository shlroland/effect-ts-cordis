import { Cordis, Plugin } from "@etsc/core"
import { layer, type LoadedProfile, loadProfile, readProfileLayers, resolvePackageDirs } from "@etsc/loader"
import { Effect, Logger, Schema } from "effect"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const profileDir = join(import.meta.dir, "profile")
const hostName = "sdk-host"

class SdkStartupError extends Schema.TaggedError<SdkStartupError>()("SdkStartupError", {
  message: Schema.String
}) {}

const provide = <A>(key: string, value: A) =>
  Plugin.effect(Plugin.service<A>(key), function*() {
    return value
  })

const run = Effect.fnUntraced(function*(installAnchor: string, args: ReadonlyArray<string>) {
  const ready = Promise.withResolvers<boolean>()
  const exit = Promise.withResolvers<number>()
  const runSync = Effect.runSyncWith(yield* Effect.context<never>())
  let exitCode: number | undefined
  let loaded: LoadedProfile | undefined

  const activeEntries = Effect.gen(function*() {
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

  const profileContext = { name: "sdk-minimal", dir: profileDir }
  const host = Plugin.mergeAll(
    provide("profileContext", profileContext),
    provide("cmdlineArgs", { get: () => args }).pipe(
      Plugin.requires([Plugin.service("appExit"), Plugin.service("appReady")])
    ),
    provide("appExit", (code: number) => {
      exitCode ??= code
      exit.resolve(exitCode)
    }),
    provide("appReady", {
      onReady(listener: () => void) {
        let subscribed = true
        void ready.promise.then((started) => {
          if (started && subscribed) listener()
        })
        return () => {
          subscribed = false
        }
      }
    }),
    provide("loader", {
      async await() {
        if (!await ready.promise) throw new Error("SDK profile did not start")
      },
      entries: () => runSync(activeEntries)
    })
  )

  return yield* Effect.gen(function*() {
    const profile = yield* readProfileLayers({ dir: profileDir, installAnchor })
    if (profile.skipped.length > 0) {
      return yield* new SdkStartupError({
        message: profile.skipped.map(({ packageName, reason }) => `${packageName}: ${reason}`).join("\n")
      })
    }
    const packageDirs = yield* resolvePackageDirs({ profileDir, installAnchor })
    loaded = yield* loadProfile({
      base: [{ id: hostName, name: hostName }, ...profile.base],
      layers: profile.layers,
      catalog: new Map([[hostName, () => host]]),
      profileContext,
      packageDirs,
      name: profileContext.name
    })
    if (exitCode !== undefined) return exitCode
    const errors = [
      ...loaded.unknown.map(({ id, name }) => `${id}: cannot load ${name}`),
      ...loaded.failed.map(({ message }) => message)
    ]
    if (loaded.launched.cordis.get("sdkSessionActivation") === undefined) errors.push("SDK server did not activate")
    if (errors.length > 0) return yield* new SdkStartupError({ message: errors.join("\n") })

    ready.resolve(true)
    return yield* Effect.promise(() => exit.promise)
  }).pipe(Effect.ensuring(Effect.sync(() => ready.resolve(false))))
})

if (import.meta.main) {
  const [anchor, ...args] = process.argv.slice(2)
  if (anchor === undefined) {
    process.stderr.write("Usage: bun examples/dsh-sdk-minimal/Run.ts <installation/package.json>\n")
    process.exitCode = 1
  } else {
    try {
      process.exitCode = await Effect.runPromise(
        Effect.scoped(run(resolve(anchor), args)).pipe(
          Effect.provide(layer),
          Effect.provideService(Logger.LogToStderr, true)
        )
      )
    } catch (error) {
      process.stderr.write(`${String(error)}\n`)
      process.exitCode = 1
    }
  }
}
