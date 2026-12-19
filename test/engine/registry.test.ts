import { describe, expect, test } from "bun:test"
import { Context, Deferred, Effect, Fiber, Option, Ref, Stream } from "effect"
import * as InstanceId from "../../packages/core/src/engine/Instance/internal/id.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import { run } from "../utils/run.ts"

interface Db {
  readonly query: (sql: string) => string
}

const Database = Plugin.service("database")<Db>()
const BareDatabase = Context.Service<Db>("database")

describe("Registry", () => {
  test("provide then get by Plugin.service tag", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const db = { query: (sql: string) => `ok:${sql}` }
      yield* registry.provide(Database, db)
      expect(yield* registry.get(Database)).toBe(db)
      expect((yield* registry.get(Database)).query("select 1")).toBe("ok:select 1")
    }))
  })

  test("get without provide fails with ServiceNotFound", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const error = yield* Effect.flip(registry.get(Database))
      expect(error).toBeInstanceOf(Registry.ServiceNotFound)
      expect(error._tag).toBe("ServiceNotFound")
      expect(error.key).toBe("database")
    }))
  })

  test("unregister removes the service", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      yield* registry.provide(Database, { query: () => "x" })
      yield* registry.unregister(Database)
      const error = yield* Effect.flip(registry.get(Database))
      expect(error).toBeInstanceOf(Registry.ServiceNotFound)
    }))
  })

  test("same-owner second provide replaces in place with new generation", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const ownerId = InstanceId.makeInstanceId()
      const owner = {
        id: ownerId,
        name: "provider-a",
        status: Effect.succeed("Active" as const)
      }
      const gen1 = yield* registry.provide(Database, { query: () => "v1" }, undefined, owner)
      const gen2 = yield* registry.provide(Database, { query: () => "v2" }, undefined, owner)
      expect(gen1).toBe(1)
      expect(gen2).toBe(2)
      expect((yield* registry.get(Database)).query("")).toBe("v2")
    }))
  })

  test("withdrawing a replacement waits for its consumer after the old ticket is released", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const registry = yield* Registry.make
      const realm = Registry.DefaultRealm
      const owner: Registry.ServiceOwner = {
        id: InstanceId.makeInstanceId(),
        name: "provider",
        status: Effect.succeed("Active")
      }
      const child = { id: InstanceId.makeInstanceId() }
      const oldTicket = { tag: Database, realm, unloaded: yield* Deferred.make<void>() }
      const newTicket = { tag: Database, realm, unloaded: yield* Deferred.make<void>() }

      yield* registry.provide(Database, { query: () => "v1" }, realm, owner)
      yield* registry.registerDependent(Database, { id: child.id, unloaded: oldTicket.unloaded }, realm)
      const generation = yield* registry.provide(Database, { query: () => "v2" }, realm, owner)
      yield* registry.registerDependent(Database, { id: child.id, unloaded: newTicket.unloaded }, realm)
      const binding = registry.bindingForDependent(Database, realm, child.id)
      expect(Option.getOrUndefined(yield* binding)?.generation).toBe(generation)

      yield* Deferred.succeed(oldTicket.unloaded, void 0)
      yield* registry.unregisterDependent(oldTicket, child)
      const generationAfterOldCleanup = Option.getOrUndefined(yield* binding)?.generation

      const withdrawal = yield* registry.withdrawAtGeneration(Database, realm, generation).pipe(
        Effect.andThen(() => Deferred.isDone(newTicket.unloaded)),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Deferred.succeed(newTicket.unloaded, void 0)
      const unloadedWhenWithdrawReturned = yield* Fiber.join(withdrawal)

      expect({ generationAfterOldCleanup, unloadedWhenWithdrawReturned }).toEqual({
        generationAfterOldCleanup: generation,
        unloadedWhenWithdrawReturned: true
      })
      expect(yield* binding).toEqual(Option.none())
    }))
  })

  test("releasing one ticket keeps the other ticket on the same generation", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const registry = yield* Registry.make
      const realm = Registry.DefaultRealm
      const id = InstanceId.makeInstanceId()
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      yield* registry.provide(Database, { query: () => "ok" }, realm)
      for (const unloaded of [first, second]) yield* registry.registerDependent(Database, { id, unloaded }, realm)
      yield* Deferred.succeed(second, void 0)
      yield* registry.unregisterDependent({ tag: Database, realm, unloaded: second }, { id })
      expect(Option.isSome(yield* registry.bindingForDependent(Database, realm, id))).toBe(true)
      const withdrawal = yield* registry.unregister(Database, realm).pipe(
        Effect.andThen(Deferred.isDone(first)),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Deferred.succeed(first, void 0)
      expect(yield* Fiber.join(withdrawal)).toBe(true)
    }))
  })

  test("only a successful realm move wakes Registry subscribers", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const registry = yield* Registry.make
      const generation = yield* registry.provide(Database, { query: () => "ok" }, "A")
      yield* registry.moveBinding(Database.key, "A", "B", generation + 1)
      expect(yield* Stream.runHead(registry.changes)).toEqual(Option.some(1))
      yield* registry.moveBinding(Database.key, "A", "B", generation)
      expect(yield* Stream.runHead(registry.changes)).toEqual(Option.some(2))
      expect((yield* registry.get(Database, "B")).query("")).toBe("ok")
    }))
  })

  test("second provide on the same realm fails with ServiceAlreadyRegistered", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      yield* registry.provide(Database, { query: () => "v1" })
      const error = yield* Effect.flip(
        registry.provide(Database, { query: () => "v2" })
      )
      expect(error).toBeInstanceOf(Registry.ServiceAlreadyRegistered)
      expect(error.key).toBe("database")
      expect((yield* registry.get(Database)).query("")).toBe("v1")
    }))
  })

  test("unregister then provide replaces the slot", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      yield* registry.provide(Database, { query: () => "v1" })
      yield* registry.unregister(Database)
      yield* registry.provide(Database, { query: () => "v2" })
      expect((yield* registry.get(Database)).query("")).toBe("v2")
    }))
  })

  test("provide records owner; strict get hides non-Active owners", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const status = yield* Ref.make<"Active" | "Unloading" | "Loading">("Active")
      const owner = {
        id: InstanceId.makeInstanceId(),
        name: "db-fiber",
        status: Ref.get(status)
      }
      yield* registry.provide(Database, { query: () => "x" }, undefined, owner)
      expect(Option.getOrThrow(yield* registry.ownerOf(Database)).name).toBe("db-fiber")
      expect((yield* registry.get(Database, undefined, { strict: true })).query("")).toBe("x")

      yield* Ref.set(status, "Unloading")
      // Unloading/Disposed remain visible under strict (L-Unload drain).
      expect((yield* registry.get(Database, undefined, { strict: true })).query("")).toBe("x")
      yield* Ref.set(status, "Loading")
      const hidden = yield* Effect.flip(registry.get(Database, undefined, { strict: true }))
      expect(hidden).toBeInstanceOf(Registry.ServiceNotFound)
      // Non-strict still sees the slot while Loading.
      expect((yield* registry.get(Database)).query("")).toBe("x")
    }))
  })

  test("duplicate provide includes ownerName when known", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      yield* registry.provide(
        Database,
        { query: () => "x" },
        undefined,
        {
          id: InstanceId.makeInstanceId(),
          name: "provider-a",
          status: Effect.succeed("Active" as const)
        }
      )
      const error = yield* Effect.flip(
        registry.provide(Database, { query: () => "y" })
      )
      expect(error).toBeInstanceOf(Registry.ServiceAlreadyRegistered)
      expect(error.ownerName).toBe("provider-a")
    }))
  })

  test("unregister of a missing tag is a no-op", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      yield* registry.unregister(Database)
      const error = yield* Effect.flip(registry.get(Database))
      expect(error).toBeInstanceOf(Registry.ServiceNotFound)
    }))
  })

  test("Context identity is tag.key (bare Service shares slot with Plugin.service)", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const db = { query: (sql: string) => sql }
      yield* registry.provide(BareDatabase, db)
      // Same string key → same Context slot
      expect(yield* registry.get(Database)).toBe(db)
    }))
  })

  test("provide and unregister bump the changes stream", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const registry = yield* Registry.make
      const ready = yield* Deferred.make<void>()

      const fiber = yield* registry.changes.pipe(
        Stream.tap(() => Deferred.succeed(ready, void 0)),
        Stream.drop(1),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild
      )

      yield* Deferred.await(ready)
      yield* registry.provide(Database, { query: () => "x" })
      yield* registry.unregister(Database)

      const revisions = Array.from(yield* Fiber.join(fiber))
      expect(revisions).toEqual([1, 2])
    }))
  })

  test("a subscriber can synchronously provide another service on a change", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const registry = yield* Registry.make
      const derived = Plugin.service("derived")<string>()
      const subscriber = yield* registry.changes.pipe(
        Stream.drop(1),
        Stream.take(1),
        Stream.runForEach(() => Effect.sync(() => Effect.runSync(registry.provide(derived, "ready")))),
        Effect.forkChild({ startImmediately: true })
      )

      yield* registry.provide(Database, { query: () => "x" })
      yield* Fiber.join(subscriber)

      expect(yield* registry.get(derived)).toBe("ready")
      expect(yield* registry.changes.pipe(Stream.runHead)).toEqual(Option.some(2))
    }))
  })
})

test("realm reflection requires a single binding and failed writes preserve that binding", () => {
  run(Effect.gen(function*() {
    const registry = yield* Registry.make
    const realm = Symbol("private")
    const id = InstanceId.makeInstanceId()
    const db = Plugin.service("database")<string>()
    const other = Plugin.service("another")<string>()
    expect(Option.isNone(yield* registry.bindingInRealm(realm))).toBe(true)
    expect((yield* Effect.flip(registry.set(db, realm, id, "new")))._tag).toBe("ServiceNotFound")
    const generation = yield* registry.provide(db, "live", realm)
    expect((yield* Effect.flip(registry.set(db, realm, id, "new")))._tag).toBe("ServiceOwnerMismatch")
    const binding = Option.getOrThrow(yield* registry.bindingInRealm(realm))
    expect([binding.key, binding.value, binding.generation]).toEqual(["database", "live", generation])
    yield* registry.provide(other, "second", realm)
    expect(Option.isNone(yield* registry.bindingInRealm(realm))).toBe(true)
    yield* registry.unregister(other, realm)
    expect(Option.getOrThrow(yield* registry.bindingInRealm(realm)).value).toBe("live")
  }))
})
