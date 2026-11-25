import { Effect, Exit } from "effect"
import * as EngineContext from "../../EngineContext.ts"
import type { PluginService } from "../../Plugin/internal/service.ts"
import type { RealmLabel, Registry, ServiceNotFound } from "../../Registry/internal/core.ts"

export interface CommittedEntry {
  readonly tag: PluginService<any>
  readonly value: unknown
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
      const exit = yield* Effect.exit(registry.get(tag, realm, { strict: true }))
      const tearingDown = yield* registry.isTearingDown(tag, realm)
      if (Exit.isFailure(exit) || tearingDown) {
        missing.push(tag.pluginKey)
      }
    }
    return missing
  })

export const snapshot = (
  registry: Registry,
  requirements: Requirements,
  ctx: EngineContext.EngineContext
): Effect.Effect<CommittedView, ServiceNotFound> =>
  Effect.gen(function*() {
    const entries: Array<CommittedEntry> = []
    for (const tag of requirements) {
      const realm = EngineContext.realmFor(ctx, tag.pluginKey)
      const value = yield* registry.get(tag, realm)
      entries.push({ tag, value, realm })
    }
    return entries
  })

export const isStale = (
  registry: Registry,
  committed: CommittedView
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    for (const entry of committed) {
      const exit = yield* Effect.exit(registry.get(entry.tag, entry.realm))
      if (Exit.isFailure(exit)) {
        return true
      }
      const tearingDown = yield* registry.isTearingDown(entry.tag, entry.realm)
      if (tearingDown) {
        return true
      }
      if (!Object.is(entry.value, exit.value)) {
        return true
      }
    }
    return false
  })
