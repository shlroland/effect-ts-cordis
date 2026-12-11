import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as EngineContext from "../../packages/core/src/engine/EngineContext.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import { run } from "../utils/run.ts"

interface Db {
  readonly query: () => string
}

const Database = Plugin.service("database")<Db>()

describe("EngineContext.isolate", () => {
  test("make resolves every name to DefaultRealm", () => {
    const ctx = EngineContext.make()
    expect(EngineContext.realmFor(ctx, "database")).toBe(Registry.DefaultRealm)
  })

  test("isolate without label yields unique realms", () => {
    const root = EngineContext.make()
    const a = EngineContext.isolate(root, "database")
    const b = EngineContext.isolate(root, "database")
    expect(EngineContext.realmFor(a, "database")).not.toBe(
      EngineContext.realmFor(b, "database")
    )
    expect(EngineContext.realmFor(a, "database")).not.toBe(Registry.DefaultRealm)
  })

  test("isolate with same label shares a realm", () => {
    const root = EngineContext.make()
    const a = EngineContext.isolate(root, "database", "lab")
    const b = EngineContext.isolate(root, "database", "lab")
    expect(EngineContext.realmFor(a, "database")).toBe("lab")
    expect(EngineContext.realmFor(b, "database")).toBe("lab")
  })

  test("isolate does not mutate the parent", () => {
    const root = EngineContext.make()
    const child = EngineContext.isolate(root, "database", "lab")
    expect(EngineContext.realmFor(root, "database")).toBe(Registry.DefaultRealm)
    expect(EngineContext.realmFor(child, "database")).toBe("lab")
  })

  test("different isolate realms see different Registry slots", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const root = EngineContext.make()
      const a = EngineContext.isolate(root, "database")
      const b = EngineContext.isolate(root, "database")
      const dbA = { query: () => "a" }
      const dbB = { query: () => "b" }
      yield* registry.provide(Database, dbA, EngineContext.realmFor(a, "database"))
      yield* registry.provide(Database, dbB, EngineContext.realmFor(b, "database"))
      expect(yield* registry.get(Database, EngineContext.realmFor(a, "database"))).toBe(dbA)
      expect(yield* registry.get(Database, EngineContext.realmFor(b, "database"))).toBe(dbB)
    }))
  })

  test("same isolate label shares one Registry slot", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const root = EngineContext.make()
      const a = EngineContext.isolate(root, "database", "lab")
      const b = EngineContext.isolate(root, "database", "lab")
      const db = { query: () => "shared" }
      yield* registry.provide(Database, db, EngineContext.realmFor(a, "database"))
      expect(yield* registry.get(Database, EngineContext.realmFor(b, "database"))).toBe(db)
    }))
  })
})
