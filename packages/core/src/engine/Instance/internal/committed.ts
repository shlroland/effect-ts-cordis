import { Effect, Option, Stream } from "effect"
import * as EngineContext from "../../EngineContext.ts"
import type { PluginService } from "../../Plugin/internal/service.ts"
import { type RealmLabel, type Registry, ServiceNotFound } from "../../Registry/internal/core.ts"
import type { InstanceId } from "./id.ts"

export interface CommittedEntry {
  readonly tag: PluginService<any>
  readonly value: unknown
  readonly generation: number
  readonly realm: RealmLabel
}

export type Requirements = ReadonlyArray<PluginService<any>>

export type CommittedView = ReadonlyArray<CommittedEntry>

/** Pure Registry query — no Instance side effects. */
export const missingKeys = (
  registry: Registry,
  requirements: Requirements,
  ctx: EngineContext.EngineContext
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function*() {
    const missing: Array<string> = []
    for (const tag of requirements) {
      const realm = EngineContext.realmFor(ctx, tag.pluginKey)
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
  ctx: EngineContext.EngineContext,
  consumer: InstanceId
): Effect.Effect<CommittedView, ServiceNotFound> =>
  Effect.gen(function*() {
    const entries: Array<CommittedEntry> = []
    for (const tag of requirements) {
      const realm = EngineContext.realmFor(ctx, tag.pluginKey)
      const found = yield* registry.bindingForDependent(tag, realm, consumer)
      if (Option.isNone(found)) return yield* new ServiceNotFound({ key: tag.key })
      const { generation } = found.value
      const value = yield* registry.get(tag, realm, { strict: true, generation })
      if (yield* registry.isTearingDown(tag, realm)) return yield* new ServiceNotFound({ key: tag.key })
      entries.push({ tag, realm, value, generation })
    }
    return entries
  })

export const isStale = (
  registry: Registry,
  committed: CommittedView,
  ctx?: EngineContext.EngineContext
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    for (const entry of committed) {
      const realm = ctx === undefined ? entry.realm : EngineContext.realmFor(ctx, entry.tag.pluginKey)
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

export const activationGuard = Effect.fnUntraced(function*(
  registry: Registry,
  committed: CommittedView,
  ctx: EngineContext.EngineContext
) {
  const current = registry.isCurrentGeneration?.bind(registry)
  if (current !== undefined) {
    return () =>
      committed.every(({ tag, generation }) => current(tag, EngineContext.realmFor(ctx, tag.pluginKey), generation))
  }
  if (committed.length === 0) return () => true

  // Older Registry implementations expose only effectful lookups and the replayed revision.
  // A change during those lookups requires a fresh pass over the same load.
  const revision = Stream.runHead(registry.changes)
  let before = yield* revision
  while (true) {
    for (const entry of committed) {
      const realm = EngineContext.realmFor(ctx, entry.tag.pluginKey)
      const binding = yield* registry.lookupBinding(entry.tag, realm)
      if (
        Option.isNone(binding) || binding.value.generation !== entry.generation ||
        (yield* registry.isTearingDown(entry.tag, realm))
      ) return () => false
    }
    const after = yield* revision
    if (Option.getOrUndefined(before) === Option.getOrUndefined(after)) return () => true
    before = after
    yield* Effect.yieldNow
  }
})
