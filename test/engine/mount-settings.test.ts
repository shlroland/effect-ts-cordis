import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as MountSettings from "../../packages/core/src/engine/MountSettings.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import { run } from "../utils/run.ts"

interface Db {
  readonly query: () => string
}

const Database = Plugin.service("database")<Db>()

describe("MountSettings.isolate", () => {
  test("make resolves every name to DefaultRealm", () => {
    const settings = MountSettings.make()
    expect(MountSettings.realmFor(settings, "database")).toBe(Registry.DefaultRealm)
  })

  test("isolate without label yields unique realms", () => {
    const root = MountSettings.make()
    const a = MountSettings.isolate(root, "database")
    const b = MountSettings.isolate(root, "database")
    expect(MountSettings.realmFor(a, "database")).not.toBe(
      MountSettings.realmFor(b, "database")
    )
    expect(MountSettings.realmFor(a, "database")).not.toBe(Registry.DefaultRealm)
  })

  test("isolate with same label shares a realm", () => {
    const root = MountSettings.make()
    const a = MountSettings.isolate(root, "database", "lab")
    const b = MountSettings.isolate(root, "database", "lab")
    expect(MountSettings.realmFor(a, "database")).toBe("lab")
    expect(MountSettings.realmFor(b, "database")).toBe("lab")
  })

  test("isolate does not mutate the parent", () => {
    const root = MountSettings.make()
    const child = MountSettings.isolate(root, "database", "lab")
    expect(MountSettings.realmFor(root, "database")).toBe(Registry.DefaultRealm)
    expect(MountSettings.realmFor(child, "database")).toBe("lab")
  })

  test("different isolate realms see different Registry slots", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const root = MountSettings.make()
      const a = MountSettings.isolate(root, "database")
      const b = MountSettings.isolate(root, "database")
      const dbA = { query: () => "a" }
      const dbB = { query: () => "b" }
      yield* registry.provide(Database, dbA, MountSettings.realmFor(a, "database"))
      yield* registry.provide(Database, dbB, MountSettings.realmFor(b, "database"))
      expect(yield* registry.get(Database, MountSettings.realmFor(a, "database"))).toBe(dbA)
      expect(yield* registry.get(Database, MountSettings.realmFor(b, "database"))).toBe(dbB)
    }))
  })

  test("same isolate label shares one Registry slot", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const root = MountSettings.make()
      const a = MountSettings.isolate(root, "database", "lab")
      const b = MountSettings.isolate(root, "database", "lab")
      const db = { query: () => "shared" }
      yield* registry.provide(Database, db, MountSettings.realmFor(a, "database"))
      expect(yield* registry.get(Database, MountSettings.realmFor(b, "database"))).toBe(db)
    }))
  })
})
