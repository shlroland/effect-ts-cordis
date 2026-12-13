/**
 * S6.R1 — facade provide(name) shares Registry identity with Plugin.service(name).
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import * as Events from "../../packages/core/src/engine/Events.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import { make as makeKernelLogger } from "../../packages/core/src/engine/Logger.ts"
import * as MountSettings from "../../packages/core/src/engine/MountSettings.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import type * as App from "../../packages/core/src/runtime/App.ts"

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
  test("set retains the binding and closing the root withdraws it from Registry", async () => {
    const ctx = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const tag = Plugin.service("counter")<number>()
      const withdraw = ctx.provide("counter")
      ctx.set("counter", 1)
      expect(ctx.get("counter")).toBe(1)
      expect(yield* ctx.serviceRegistry.get(tag)).toBe(1)
      yield* Effect.promise(withdraw)
      expect(ctx.get("counter")).toBeUndefined()
      expect(ctx.hasProvided("counter")).toBe(false)

      ctx.provide("counter", 2)
      yield* Effect.promise(withdraw)
      expect(ctx.get("counter")).toBe(2)
      return ctx
    })))
    expect(ctx.get("counter")).toBeUndefined()
    expect(ctx.hasProvided("counter")).toBe(false)
  })

  test("realms with identical symbol descriptions have independent bindings", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const root = yield* Context.make
      const first = root.isolate("counter", Symbol("local"))
      const second = root.isolate("counter", Symbol("local"))
      const withdraw = first.provide("counter", 1)
      second.provide("counter", 2)
      expect(first.get("counter")).toBe(1)
      expect(second.get("counter")).toBe(2)
      yield* Effect.promise(withdraw)
      expect(first.get("counter")).toBeUndefined()
      expect(second.get("counter")).toBe(2)
    })))
  })

  test("facade provide wakes a native requires(Plugin.service) plugin", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const events = yield* Events.make()
      const mountSettings = MountSettings.make()
      const launched = yield* Effect.gen(function*() {
        const registry = yield* Registry.Registry
        const root = yield* Instance.use(BotLive, {
          name: "app",
          events,
          settings: mountSettings
        })
        yield* Effect.addFinalizer(() => Instance.dispose(root))
        return {
          root,
          registry,
          events,
          logger: yield* makeKernelLogger(),
          mountSettings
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
