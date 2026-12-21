import { describe, expect, test } from "bun:test"
import { Effect, Option, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as MountSettings from "../../packages/core/src/engine/MountSettings.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import { run } from "../utils/run.ts"

interface Db {
  readonly query: (sql: string) => string
}

const Database = Plugin.service("database")<Db>()

describe("Registry realms", () => {
  test("moving a service wakes the destination and unloads the source consumer", async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const registry = yield* Registry.Registry
        const db = Plugin.service("moved-db")<string>()
        const graph = Plugin.gen([db], function*() {
          yield* db
        })
        const install = (realm: string) =>
          Effect.acquireRelease(
            Instance.use(graph, { settings: MountSettings.isolate(MountSettings.make(), db.pluginKey, realm) }),
            Instance.dispose
          )
        const generation = yield* registry.provide(db, "same connection", "A")
        const source = (yield* (yield* install("A")).children)[0]!
        const target = (yield* (yield* install("B")).children)[0]!
        const wait = (child: Instance.Instance, status: "Pending" | "Active") =>
          Stream.runHead(
            Stream.filter(
              child.states,
              (s) => s.status === status && (status === "Active" || Option.isSome(s.waitReason))
            )
          )
        yield* wait(source, "Active")
        yield* wait(target, "Pending")
        yield* registry.moveBinding(db.key, "A", "B", generation)
        yield* wait(source, "Pending")
        yield* wait(target, "Active")
        expect(yield* registry.get(db, "B")).toBe("same connection")
      })).pipe(Effect.provide(Registry.layer), Effect.timeout("2 seconds"))
    )
  })

  test("default realm provide/get stays on DefaultRealm", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const db = { query: (sql: string) => `default:${sql}` }
      yield* registry.provide(Database, db)
      expect(yield* registry.get(Database)).toBe(db)
      expect(yield* registry.get(Database, Registry.DefaultRealm)).toBe(db)
    }))
  })

  test("different realms keep independent implementations", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const realmA = Symbol("realm-a")
      const realmB = Symbol("realm-b")
      const dbA = { query: (sql: string) => `a:${sql}` }
      const dbB = { query: (sql: string) => `b:${sql}` }

      yield* registry.provide(Database, dbA, realmA)
      yield* registry.provide(Database, dbB, realmB)

      expect(yield* registry.get(Database, realmA)).toBe(dbA)
      expect(yield* registry.get(Database, realmB)).toBe(dbB)
      const missing = yield* Effect.flip(registry.get(Database))
      expect(missing).toMatchObject({ _tag: "ServiceNotFound" })
    }))
  })

  test("same realm label shares one slot (second provide rejected)", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const shared = "lab"
      const db = { query: (sql: string) => `shared:${sql}` }

      yield* registry.provide(Database, db, shared)
      expect(yield* registry.get(Database, shared)).toBe(db)
      const db2 = { query: (sql: string) => `shared2:${sql}` }
      const error = yield* Effect.flip(registry.provide(Database, db2, shared))
      expect(error).toBeInstanceOf(Registry.ServiceAlreadyRegistered)
      expect(yield* registry.get(Database, shared)).toBe(db)
    }))
  })

  test("unregister only removes the targeted realm", () => {
    run(Effect.gen(function*() {
      const registry = yield* Registry.make
      const realmA = Symbol("realm-a")
      const realmB = Symbol("realm-b")
      const dbA = { query: () => "a" }
      const dbB = { query: () => "b" }

      yield* registry.provide(Database, dbA, realmA)
      yield* registry.provide(Database, dbB, realmB)
      yield* registry.unregister(Database, realmA)

      const missing = yield* Effect.flip(registry.get(Database, realmA))
      expect(missing).toMatchObject({ _tag: "ServiceNotFound" })
      expect(yield* registry.get(Database, realmB)).toBe(dbB)
    }))
  })
})
