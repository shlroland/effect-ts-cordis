import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Option } from "effect"
import * as InstanceId from "../../packages/core/src/engine/Instance/internal/id.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

const owner = (): Registry.ServiceOwner => ({
  id: InstanceId.makeInstanceId(),
  name: "owner",
  status: Effect.succeed("Active")
})

test("native publication cannot add or replace a binding while its owner's dependent is unloading", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const registry = yield* Registry.make
      const provider = owner()
      const db = Plugin.service("db")<string>()
      const fresh = Plugin.service("fresh")<string>()
      const generation = yield* registry.provide(db, "original", undefined, provider)
      const unloaded = yield* Deferred.make<void>()
      yield* registry.registerDependent(db, { id: InstanceId.makeInstanceId(), unloaded })
      const drain = yield* Effect.forkChild(registry.awaitOwnerDependents(provider.id))
      while (!(yield* registry.isTearingDown(db))) yield* Effect.yieldNow
      for (const tag of [db, fresh]) {
        expect(yield* Effect.flip(registry.provide(tag, "late", undefined, provider))).toBeInstanceOf(
          Registry.ServiceOwnerDraining
        )
      }
      expect(Option.getOrThrow(yield* registry.lookupBinding(db)).generation).toBe(generation)
      expect(Option.isNone(yield* registry.lookupBinding(fresh))).toBe(true)
      yield* Deferred.succeed(unloaded, undefined)
      yield* Fiber.join(drain)
    }).pipe(Effect.timeout("2 seconds"))
  )
})

test("an owner can publish again after every overlapping cleanup finishes", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const registry = yield* Registry.make
      const provider = owner()
      const fresh = Plugin.service("fresh")<string>()
      const entered = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const first = yield* Effect.forkChild(registry.withOwnerDrain(
        provider.id,
        Effect.gen(function*() {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(finish)
        })
      ))
      yield* Deferred.await(entered)
      yield* registry.withOwnerDrain(provider.id, Effect.void)
      expect(yield* Effect.flip(registry.provide(fresh, "early", undefined, provider))).toBeInstanceOf(
        Registry.ServiceOwnerDraining
      )
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(first)
      yield* registry.provide(fresh, "reloaded", undefined, provider)
      expect(yield* registry.get(fresh)).toBe("reloaded")
    }).pipe(Effect.timeout("2 seconds"))
  )
})
