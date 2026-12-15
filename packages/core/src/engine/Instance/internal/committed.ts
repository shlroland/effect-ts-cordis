import { Effect, Option, type Scope, Stream } from "effect"
import * as MountSettings from "../../MountSettings.ts"
import type { PluginService } from "../../Plugin/internal/service.ts"
import { type RealmLabel, type Registry, ServiceNotFound } from "../../Registry/internal/core.ts"
import type { InstanceId } from "./id.ts"

export interface CommittedEntry {
  readonly tag: PluginService<any, any>
  readonly value: unknown
  readonly provider: Scope.Scope | undefined
  readonly generation: number
  readonly realm: RealmLabel
}

export type Requirements = ReadonlyArray<PluginService<any, any>>

export type CommittedView = ReadonlyArray<CommittedEntry>

/** Pure Registry query — no Instance side effects. */
export const missingKeys = (
  registry: Registry,
  requirements: Requirements,
  settings: MountSettings.MountSettings
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function*() {
    const missing: Array<string> = []
    for (const tag of requirements) {
      const realm = MountSettings.realmFor(settings, tag.pluginKey)
      // Cordis strict get: owner must be Active (Service.init gate).
      const ready = yield* Effect.isSuccess(registry.get(tag, realm, { strict: true }))
      const tearingDown = yield* registry.isTearingDown(tag, realm)
      if (!ready || tearingDown) {
        missing.push(tag.pluginKey)
      }
    }
    return missing
  })

export const snapshot = (
  registry: Registry,
  requirements: Requirements,
  settings: MountSettings.MountSettings,
  consumer: InstanceId
): Effect.Effect<CommittedView, ServiceNotFound> =>
  Effect.gen(function*() {
    const entries: Array<CommittedEntry> = []
    for (const tag of requirements) {
      const realm = MountSettings.realmFor(settings, tag.pluginKey)
      const found = yield* registry.bindingForDependent(tag, realm, consumer)
      if (Option.isNone(found)) return yield* new ServiceNotFound({ key: tag.key })
      const { generation } = found.value
      const value = yield* registry.get(tag, realm, { strict: true, generation })
      if (yield* registry.isTearingDown(tag, realm)) return yield* new ServiceNotFound({ key: tag.key })
      entries.push({ tag, realm, value, generation, provider: found.value.owner?.scope })
    }
    return entries
  })

export const isStale = (
  registry: Registry,
  committed: CommittedView,
  settings?: MountSettings.MountSettings
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    for (const entry of committed) {
      const realm = settings === undefined ? entry.realm : MountSettings.realmFor(settings, entry.tag.pluginKey)
      const tearingDown = yield* registry.isTearingDown(entry.tag, realm)
      if (
        tearingDown ||
        !(yield* Effect.isSuccess(registry.get(entry.tag, realm, { strict: true, generation: entry.generation })))
      ) {
        return true
      }
    }
    return false
  })

export const readRevision = (registry: Registry) => {
  const current = registry.currentRevision?.bind(registry)
  return current === undefined
    ? Stream.runHead(registry.changes).pipe(Effect.map(Option.getOrUndefined))
    : Effect.sync(current)
}

export const activationGuard = Effect.fnUntraced(function*(
  registry: Registry,
  committed: CommittedView,
  settings: MountSettings.MountSettings,
  revision: number | undefined
) {
  const current = registry.isCurrentGeneration?.bind(registry)
  if (current === undefined) {
    for (const entry of committed) {
      const realm = MountSettings.realmFor(settings, entry.tag.pluginKey)
      const binding = yield* registry.lookupBinding(entry.tag, realm)
      if (
        Option.isNone(binding) || binding.value.generation !== entry.generation ||
        (yield* registry.isTearingDown(entry.tag, realm))
      ) return () => false
    }
  }

  // Older registries expose the current revision only through their replayed stream.
  if (registry.currentRevision === undefined && (yield* readRevision(registry)) !== revision) return () => false
  return () =>
    (registry.currentRevision === undefined || registry.currentRevision() === revision) &&
    (current === undefined ||
      committed.every(({ tag, generation }) =>
        current(tag, MountSettings.realmFor(settings, tag.pluginKey), generation)
      ))
})
