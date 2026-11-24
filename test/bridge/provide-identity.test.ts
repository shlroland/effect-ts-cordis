/**
 * S6.R1 — facade provide(name) shares Registry identity with Plugin.service(name).
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../src/bridge/Context.ts"
import * as EngineContext from "../../src/engine/EngineContext.ts"
import * as Events from "../../src/engine/Events.ts"
import * as Instance from "../../src/engine/Instance.ts"
import * as Plugin from "../../src/engine/Plugin.ts"
import * as Registry from "../../src/engine/Registry.ts"
import type * as App from "../../src/runtime/App.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

interface Bot {
  readonly ready: true
  readonly ping: () => string
}

const Database = Plugin.service<Db>("database")
const Logger = Plugin.service<Log>("logger")
const BotTag = Plugin.service<Bot>("bot")

/** Native consumer only — stays Pending until facade provides deps. */
const BotLive = Plugin.effect(BotTag, function*() {
  const db = yield* Database
  const log = yield* Logger
  log.info("bot boot")
  return {
    ready: true as const,
    ping: () => db.query("ping")
  } satisfies Bot
}).pipe(Plugin.requires([Database, Logger]))

describe("provide identity (S6.R1)", () => {
  test("facade provide wakes a native requires(Plugin.service) plugin", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const events = yield* Events.make()
      const engineContext = EngineContext.make()
      const launched = yield* Effect.gen(function*() {
        const registry = yield* Registry.Registry
        const root = yield* Instance.use(BotLive, {
          name: "app",
          events,
          context: engineContext
        })
        yield* Effect.addFinalizer(() => Instance.dispose(root))
        return {
          root,
          registry,
          events,
          engineContext
        } satisfies App.Launched
      }).pipe(Effect.provide(Registry.layer))

      const bot = (yield* launched.root.children)[0]!
      expect(yield* bot.status).toBe("Pending")

      const ctx = yield* Context.from(launched)
      ctx.provide("database", { query: (sql: string) => `ok:${sql}` })
      ctx.provide("logger", { info: (_msg: string) => undefined })

      yield* Effect.gen(function*() {
        while ((yield* bot.status) !== "Active") {
          if ((yield* bot.status) === "Failed") {
            return yield* Effect.die("bot Failed")
          }
          yield* Effect.sleep("5 millis")
        }
      }).pipe(Effect.timeout("2 seconds"), Effect.orDie)

      expect(yield* bot.status).toBe("Active")
      expect((yield* launched.registry.get(BotTag)).ping()).toBe("ok:ping")
      expect((ctx as any).database.query("x")).toBe("ok:x")
    })))
  })
})
