import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { createRegistry, ServiceNotFound } from "../../src/engine/registry.ts"
import { run } from "../utils/run.ts"

describe("Registry", () => {
  test("provide then get returns the value", () => {
    run(Effect.gen(function*() {
      const registry = yield* createRegistry()
      const db = { query: (sql: string) => `ok:${sql}` }
      yield* registry.provide("database", db)
      expect(yield* registry.get<typeof db>("database")).toBe(db)
      expect((yield* registry.get<typeof db>("database")).query("select 1")).toBe("ok:select 1")
    }))
  })

  test("get without provide fails with ServiceNotFound", () => {
    run(Effect.gen(function*() {
      const registry = yield* createRegistry()
      const error = yield* Effect.flip(registry.get("database"))
      expect(error).toBeInstanceOf(ServiceNotFound)
      expect(error._tag).toBe("ServiceNotFound")
      expect(error.name).toBe("database")
    }))
  })

  test("unregister removes the service", () => {
    run(Effect.gen(function*() {
      const registry = yield* createRegistry()
      yield* registry.provide("database", { ok: true })
      yield* registry.unregister("database")
      const error = yield* Effect.flip(registry.get("database"))
      expect(error).toBeInstanceOf(ServiceNotFound)
    }))
  })

  test("provide overwrites an existing name", () => {
    run(Effect.gen(function*() {
      const registry = yield* createRegistry()
      yield* registry.provide("database", { version: 1 })
      yield* registry.provide("database", { version: 2 })
      expect(yield* registry.get<{ version: number }>("database")).toEqual({ version: 2 })
    }))
  })

  test("unregister of a missing name is a no-op", () => {
    run(Effect.gen(function*() {
      const registry = yield* createRegistry()
      yield* registry.unregister("missing")
      const error = yield* Effect.flip(registry.get("missing"))
      expect(error).toBeInstanceOf(ServiceNotFound)
    }))
  })
})
