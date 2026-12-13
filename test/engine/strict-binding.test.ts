import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

for (const change of ["withdrawn", "replaced"]) {
  test(`strict reads cannot admit a binding ${change} before its owner became ready`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.make
      const owner = yield* Effect.acquireRelease(Instance.make({ name: "owner" }), Instance.dispose)
      const db = Plugin.service("db")<string>()
      const checking = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const generation = yield* registry.provide(db, "old", undefined, {
        id: owner.id,
        name: owner.name,
        status: Effect.gen(function*() {
          yield* Deferred.succeed(checking, undefined)
          yield* Deferred.await(resume)
          return yield* owner.status
        })
      })
      const read = yield* registry.get(db, undefined, { strict: true, generation }).pipe(
        Effect.option,
        Effect.forkChild
      )
      yield* Deferred.await(checking)
      if (change === "withdrawn") yield* registry.unregister(db)
      else yield* registry.provide(db, "new", undefined, owner)
      yield* owner.transition("Loading")
      yield* owner.transition("Active")
      yield* Deferred.succeed(resume, undefined)
      expect((yield* Fiber.join(read))._tag).toBe("None")
      if (change === "replaced") expect(yield* registry.get(db, undefined, { strict: true })).toBe("new")
    })))
  })
}
