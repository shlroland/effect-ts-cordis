import { mountNative } from "../utils/run.ts"
/**
 * S6.R4 — gold path: one runtime, Cordis facade + native Plugin graph mixed.
 *
 * App.launch → Context.from → Cordis Service/plugin ↔ same Registry/Instance tree.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { Service } from "../../packages/core/src/bridge/Service.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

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

const Database = Plugin.service("database")<Db>()
const Logger = Plugin.service("logger")<Log>()
const BotTag = Plugin.service("bot")<Bot>()

const BotLive = Plugin.effect(BotTag, function*() {
  const db = yield* Database
  const log = yield* Logger
  log.info("bot boot")
  return {
    ready: true as const,
    ping: () => db.query("ping")
  } satisfies Bot
}).pipe(Plugin.requires([Database, Logger]))

class DatabaseService extends Service {
  static override readonly provide = "database"

  query(sql: string) {
    return `ok:${sql}`
  }
}

class LoggerService extends Service {
  static override readonly provide = "logger"

  readonly lines: Array<string> = []

  info(msg: string) {
    this.lines.push(msg)
  }
}

const awaitStatus = (
  instance: Instance.Instance,
  target: Instance.InstanceStatus
) =>
  Effect.gen(function*() {
    while ((yield* instance.status) !== target) {
      if ((yield* instance.status) === "Failed" && target !== "Failed") {
        return yield* Effect.die(`${instance.name} Failed while waiting for ${target}`)
      }
      yield* Effect.sleep("5 millis")
    }
  }).pipe(Effect.timeout("2 seconds"), Effect.orDie)

describe("S6.R4 gold path (Cordis ↔ native)", () => {
  test("launch + from + Cordis class plugins feed a native Plugin.effect consumer", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const launched = yield* App.launch(Plugin.mergeAll(), { name: "app" })
      const ctx = yield* Context.from(launched)
      expect(ctx.serviceRegistry).toBe(launched.registry)
      expect<unknown>(ctx.events).toBe(launched.events)
      expect(launched.root).toBe(ctx.fiber)

      // Cordis side fills Registry first (same keys as Plugin.service).
      const dbMount = yield* Effect.promise(() => ctx.plugin(DatabaseService))
      const logMount = yield* Effect.promise(() => ctx.plugin(LoggerService))
      expect((ctx as any).database).toBeInstanceOf(DatabaseService)
      expect((ctx as any).logger).toBeInstanceOf(LoggerService)

      // Native consumer mounts on the same tree and becomes Active.
      const botMount = yield* mountNative(ctx, BotLive, "bot")
      const bot = (yield* botMount.children)[0]!
      expect(yield* bot.status).toBe("Active")
      expect((yield* ctx.serviceRegistry.get(BotTag)).ping()).toBe("ok:ping")
      expect(((ctx as any).logger as LoggerService).lines).toContain("bot boot")

      // Unload Cordis database → native Bot L-Unloads to Pending.
      yield* Instance.dispose(dbMount)
      yield* awaitStatus(bot, "Pending")
      expect((ctx as any).database).toBeUndefined()
      expect(Exit.isFailure(yield* Effect.exit(ctx.serviceRegistry.get(Database)))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(ctx.serviceRegistry.get(BotTag)))).toBe(true)

      // Re-provide database recovers Bot; logger Cordis service still present.
      expect((ctx as any).logger).toBeInstanceOf(LoggerService)
      yield* Effect.promise(() => ctx.plugin(DatabaseService))
      yield* awaitStatus(bot, "Active")
      expect((yield* ctx.serviceRegistry.get(BotTag)).ping()).toBe("ok:ping")

      yield* Instance.dispose(logMount)
    })))
  })

  test("facade provide wakes a native Pending consumer on the same launch", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      // Mount Bot under launch without awaiting Active (launch only waits children of its graph).
      const launched = yield* App.launch(Plugin.mergeAll(), { name: "app" })
      const botRoot = yield* Instance.use(BotLive, {
        name: "bot",
        parent: launched.root,
        settings: launched.mountSettings,
        events: launched.events
      }).pipe(Effect.provideService(Registry.Registry, launched.registry))

      const bot = (yield* botRoot.children)[0]!
      expect(yield* bot.status).toBe("Pending")

      const ctx = yield* Context.from(launched)
      ctx.provide("database", { query: (sql: string) => `ok:${sql}` })
      ctx.provide("logger", { info: (_msg: string) => undefined })

      yield* awaitStatus(bot, "Active")
      expect((yield* launched.registry.get(BotTag)).ping()).toBe("ok:ping")
      expect((ctx as any).database.query("x")).toBe("ok:x")
    })))
  })

  test("native provides stay readable on the Cordis Proxy after Context.from", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const DatabaseLive = Plugin.effect(Database, function*() {
        return { query: (sql: string) => `native:${sql}` } satisfies Db
      })
      const launched = yield* App.launch(DatabaseLive, { name: "app" })
      const ctx = yield* Context.from(launched)

      expect((ctx as any).database.query("x")).toBe("native:x")
      expect((yield* ctx.serviceRegistry.get(Database)).query("y")).toBe("native:y")
    })))
  })
})
