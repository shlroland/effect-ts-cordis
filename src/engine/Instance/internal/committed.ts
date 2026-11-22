import { Effect, Exit } from "effect"
import type { PluginService } from "../../Plugin/internal/service.ts"
import type { Registry } from "../../Registry/internal/core.ts"
import { type ServiceNotFound } from "../../Registry/internal/core.ts"

export interface CommittedEntry {
  readonly tag: PluginService<any>
  readonly value: unknown
}

export type Requirements = ReadonlyArray<PluginService<any>>

export type CommittedView = ReadonlyArray<CommittedEntry>

/** Pure Registry query — no Instance side effects. */
export const missingKeys = (
  registry: Registry,
  requirements: Requirements
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function*() {
    const missing: Array<string> = []
    for (const tag of requirements) {
      const exit = yield* Effect.exit(registry.get(tag))
      const tearingDown = yield* registry.isTearingDown(tag)
      if (Exit.isFailure(exit) || tearingDown) {
        missing.push(tag.pluginKey)
      }
    }
    return missing
  })

export const snapshot = (
  registry: Registry,
  requirements: Requirements
): Effect.Effect<CommittedView, ServiceNotFound> =>
  Effect.gen(function*() {
    const entries: Array<CommittedEntry> = []
    for (const tag of requirements) {
      const value = yield* registry.get(tag)
      entries.push({ tag, value })
    }
    return entries
  })

export const isStale = (
  registry: Registry,
  committed: CommittedView
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    for (const entry of committed) {
      const exit = yield* Effect.exit(registry.get(entry.tag))
      if (Exit.isFailure(exit)) {
        return true
      }
      const tearingDown = yield* registry.isTearingDown(entry.tag)
      if (tearingDown) {
        return true
      }
      if (!Object.is(entry.value, exit.value)) {
        return true
      }
    }
    return false
  })
