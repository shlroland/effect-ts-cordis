import { describe, expect, test } from "bun:test"
import { Context, Deferred, Effect, Fiber, Stream } from "effect"
import { service } from "../../src/engine/Plugin/internal/core.ts"
import * as Registry from "../../src/engine/Registry/internal/core.ts"
import { run } from "../utils/run.ts"

interface Db {
  readonly query: (sql: string) => string
}

const Database = service<Db>("database")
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

  test("provide overwrites an existing tag", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      yield* registry.provide(Database, { query: () => "v1" })
      yield* registry.provide(Database, { query: () => "v2" })
      expect((yield* registry.get(Database)).query("")).toBe("v2")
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
})
