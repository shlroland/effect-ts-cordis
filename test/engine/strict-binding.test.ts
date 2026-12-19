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

for (const ready of [true, false]) {
  test(`strict reads check the latest value when set overlaps the owner status check (ready: ${ready})`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.make
      const owner = yield* Effect.acquireRelease(Instance.make({ name: "owner" }), Instance.dispose)
      const db = Plugin.service("db")<{ key: string; ready: boolean }>()
      const checking = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const checked: Array<string> = []
      const generation = yield* registry.provide(db, { key: "old", ready: true }, undefined, {
        id: owner.id,
        name: owner.name,
        status: Effect.gen(function*() {
          yield* Deferred.succeed(checking, undefined)
          yield* Deferred.await(resume)
          return yield* owner.status
        }),
        check(this: { key: string; ready: boolean }) {
          checked.push(this.key)
          return this.ready
        }
      })
      const read = yield* registry.get(db, undefined, { strict: true, generation }).pipe(
        Effect.option,
        Effect.forkChild
      )
      yield* Deferred.await(checking)
      const latest = { key: "new", ready }
      yield* registry.set(db, Registry.DefaultRealm, owner.id, latest)
      yield* owner.transition("Loading")
      yield* owner.transition("Active")
      yield* Deferred.succeed(resume, undefined)
      const result = yield* Fiber.join(read)
      expect(checked).toEqual(["new"])
      if (ready) expect(result._tag === "Some" && result.value).toBe(latest)
      else expect(result._tag).toBe("None")
    })))
  })
}

test("a check cannot approve the previous value after changing its own binding", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const registry = yield* Registry.make
    const owner = yield* Effect.acquireRelease(Instance.make({ name: "owner" }), Instance.dispose)
    const db = Plugin.service("db")<string>()
    yield* registry.provide(db, "old", undefined, {
      id: owner.id,
      name: owner.name,
      status: Effect.succeed("Active"),
      check() {
        Effect.runSync(registry.set(db, Registry.DefaultRealm, owner.id, "new"))
        return true
      }
    })
    expect((yield* Effect.option(registry.get(db, undefined, { strict: true })))._tag).toBe("None")
    expect(yield* registry.get(db, undefined, { strict: true })).toBe("new")
  })))
})
