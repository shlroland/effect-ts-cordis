import { Effect, Option } from "effect"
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
      const binding = yield* registry.lookupBinding(entry.tag, realm)
      if (Option.isNone(binding)) {
        return true
      }
      const tearingDown = yield* registry.isTearingDown(entry.tag, realm)
      if (tearingDown) {
        return true
      }
      if (
        entry.generation !== binding.value.generation ||
        !(yield* Effect.isSuccess(registry.get(entry.tag, realm, { strict: true })))
      ) {
        return true
      }
    }
    return false
  })
