/**
 * S6.R0 — Context.from(launched) shares App.launch's L1 runtime.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

interface Db {
  readonly query: (sql: string) => string
}

const Database = Plugin.service("database")<Db>()

const DatabaseLive = Plugin.effect(Database, function*() {
  return { query: (sql: string) => `ok:${sql}` } satisfies Db
})

describe("Context.from (S6.R0)", () => {
  test("shares registry, events, and root with App.launch", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const launched = yield* App.launch(DatabaseLive, { name: "app" })
      const ctx = yield* Context.from(launched)

      expect(ctx.serviceRegistry).toBe(launched.registry)
      expect<unknown>(ctx.events).toBe(launched.events)
      expect(ctx.engineContext).toBe(launched.engineContext)
      expect(launched.root).toBe(ctx.fiber)
      expect(yield* ctx.fiber.status).toBe("Active")
      expect((yield* launched.registry.get(Database)).query("x")).toBe("ok:x")
    })))
  })

  test("make bootstraps via launch + from (same shape)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      expect(yield* ctx.fiber.status).toBe("Active")
      expect(ctx.fiber.name).toBe("root")
    })))
  })
})
