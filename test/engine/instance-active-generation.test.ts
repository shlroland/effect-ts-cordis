import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

for (const change of ["replacement", "withdrawal", "unrelated publication"] as const) {
  for (const waitFor of ["owner status", "legacy binding lookup"] as const) {
    test(`Active uses current dependencies after ${change} while awaiting ${waitFor}`, async () => {
      await Effect.runPromise(
        Effect.scoped(Effect.gen(function*() {
          const base = yield* Registry.Registry
          const first = Plugin.service<string>("first")
          const second = Plugin.service<string>("second")
          const checking = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const active = yield* Deferred.make<void>()
          const loads: Array<string> = []
          const admissions: Array<string> = []
          let pauseAfterLoad = false
          const pause = Effect.gen(function*() {
            if (!pauseAfterLoad) return
            pauseAfterLoad = false
            yield* Deferred.succeed(checking, undefined)
            yield* Deferred.await(release)
          })
          const { isCurrentGeneration: _, ...legacy } = base
          const registry: Registry.Registry = waitFor === "owner status" ? base : {
            ...legacy,
            lookupBinding: (tag, realm) =>
              base.lookupBinding(tag, realm).pipe(Effect.tap(() => tag.key === second.key ? pause : Effect.void))
          }
          const root = yield* Effect.acquireRelease(
            Instance.use(Plugin.gen(Plugin.dependencies({ first, second }), function*($) {
              loads.push(yield* $.first)
              pauseAfterLoad = loads.length === 1
            })).pipe(Effect.provideService(Registry.Registry, registry)),
            Instance.dispose
          )
          const child = (yield* root.children)[0]!
          const expected = change === "unrelated publication" ? "old" : "new"
          Instance.tapStatus(child, (_, to) => {
            if (to !== "Active") return
            const value = loads.at(-1)!
            admissions.push(value)
            if (value === expected) Deferred.doneUnsafe(active, Effect.void)
          })
          const owner = { id: root.id, name: root.name, status: Effect.succeed("Active" as const) }
          yield* registry.provide(first, "old", undefined, owner)
          yield* registry.provide(second, "ready", undefined, {
            ...owner,
            status: waitFor === "owner status" ? Effect.as(pause, "Active") : owner.status
          })
          yield* Deferred.await(checking)
          expect(yield* child.status).toBe("Loading")
          if (change === "withdrawal") {
            const withdrawal = yield* Effect.forkChild(registry.unregister(first), { startImmediately: true })
            expect(yield* registry.isTearingDown(first)).toBe(true)
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(withdrawal)
            yield* registry.provide(first, "new", undefined, owner)
          } else {
            const changed = change === "replacement" ? first : Plugin.service<string>("other")
            yield* registry.provide(changed, "new", undefined, owner)
            yield* Deferred.succeed(release, undefined)
          }
          yield* Deferred.await(active)
          expect(admissions).toEqual([expected])
          expect(loads).toEqual(change === "unrelated publication" ? ["old"] : ["old", "new"])
        })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
      )
    })
  }
}
