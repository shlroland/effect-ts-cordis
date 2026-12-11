import { Plugin } from "@etsc/core"
import type { PluginFactory } from "@etsc/loader"
import { Effect, Option, Schema } from "effect"

const StorageConfig = Schema.Struct({
  root: Schema.String
})

const StorageJsonConfig = Schema.Struct({
  backend: Schema.String
})

export const Timer = Plugin.service("timer")<{
  readonly ready: true
}>()

export const Storage = Plugin.service("storage")<{
  readonly root: string
  readonly put: (key: string, value: string) => Effect.Effect<void>
  readonly get: (key: string) => Effect.Effect<Option.Option<string>>
}>()

export const StorageJson = Plugin.service("storage-json")<{
  readonly write: (key: string, value: string) => Effect.Effect<string>
}>()

export const timerLive = () =>
  Plugin.effect(Timer, function*() {
    return { ready: true as const }
  })

export const storageLive = (config: unknown) =>
  Plugin.effect(Storage, function*() {
    const parsed = yield* Schema.decodeUnknownEffect(StorageConfig)(config)
    const records = yield* Effect.acquireRelease(
      Effect.sync(() => new Map<string, string>()),
      (open) => Effect.sync(() => open.clear())
    )
    return {
      root: parsed.root,
      put: (key: string, value: string) =>
        Effect.sync(() => {
          records.set(key, value)
        }),
      get: (key: string) => Effect.sync(() => Option.fromUndefinedOr(records.get(key)))
    }
  })

export const storageJsonLive = (config: unknown) =>
  Plugin.effect(StorageJson, [Storage], function*() {
    const parsed = yield* Schema.decodeUnknownEffect(StorageJsonConfig)(config)
    const storage = yield* Storage
    return {
      write: (key: string, value: string) =>
        storage.put(key, value).pipe(Effect.map(() => `${storage.root}:${parsed.backend}:${key}`))
    }
  })

export const profileCatalog = (): ReadonlyMap<string, PluginFactory> =>
  new Map<string, PluginFactory>([
    ["timer", () => timerLive()],
    ["storage", (entry) => storageLive(entry.config)],
    ["storage-json", (entry) => storageJsonLive(entry.config)]
  ])
