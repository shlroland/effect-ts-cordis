import { mountNative } from "../utils/run.ts"
/**
 * bridge Context — Cordis-shaped shell over one L1 runtime.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Scope } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { getCordisUid } from "../../packages/core/src/bridge/internal/lifecycleEvents.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"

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

const DatabaseLive = Plugin.effect(Database, function*() {
  return { query: (sql: string) => `ok:${sql}` } satisfies Db
})

const LoggerLive = Plugin.effect(Logger, function*() {
  return { info: (_msg: string) => undefined } satisfies Log
})

const BotLive = Plugin.effect(BotTag, function*() {
  const db = yield* Database
  const log = yield* Logger
  log.info("bot boot")
  return {
    ready: true as const,
    ping: () => db.query("ping")
  } satisfies Bot
}).pipe(Plugin.requires([Database, Logger]))

const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

describe("bridge Context", () => {
  test("root fiber starts Active and disposes with Scope", async () => {
    let fiber: Instance.Instance | undefined

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      fiber = ctx.fiber
      expect(ctx.fiber.name).toBe("root")
      expect(yield* ctx.fiber.status).toBe("Active")
    })))

    expect(fiber).toBeDefined()
    expect(await Effect.runPromise(fiber!.status)).toBe("Disposed")
  })

  test("Cordis disposal closes its root when a native child finalizer dies", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let rootCleanups = 0
      const failure = new Error("native cleanup failed")
      ctx.effect(() => () => {
        rootCleanups++
      })
      yield* mountNative(
        ctx,
        Plugin.gen(function*() {
          yield* Effect.addFinalizer(() => Effect.die(failure))
        }),
        "native"
      )

      const error = yield* Effect.flip(Effect.tryPromise(() => ctx.fiber.dispose()))
      expect(error.cause).toBe(failure)
      expect(yield* ctx.fiber.status).toBe("Disposed")
      expect(rootCleanups).toBe(1)
    })))
  })

  test("Cordis disposal removes explicitly registered children after their cleanup", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const child = yield* Instance.make({ name: "registered" })
      yield* ctx.fiber.registerChild(child)
      yield* Scope.addFinalizer(
        child.scope,
        Effect.gen(function*() {
          expect(yield* ctx.fiber.children).toContain(child)
        })
      )

      yield* Effect.promise(() => ctx.fiber.dispose())
      expect(yield* child.status).toBe("Disposed")
      expect((yield* ctx.fiber.children).map((entry) => entry.name)).toEqual([])
    })))
  })

  test("proxy exposes reserved props and provided services", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      expect(ctx.fiber.name).toBe("root")
      ctx.provide("database", { query: (s: string) => s })
      expect((ctx as any).database.query("x")).toBe("x")
      expect((ctx as any).missing).toBeUndefined()
    })))
  })

  test("provide writes Registry and disposer clears bag + Registry", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const dispose = ctx.provide(
        "database",
        {
          query: (sql: string) => `ok:${sql}`
        } satisfies Db
      )

      expect((ctx as any).database.query("select 1")).toBe("ok:select 1")
      expect((yield* ctx.serviceRegistry.get(Database)).query("select 1")).toBe("ok:select 1")

      dispose()

      expect((ctx as any).database).toBeUndefined()
      const missing = yield* Effect.flip(ctx.serviceRegistry.get(Database))
      expect(missing._tag).toBe("ServiceNotFound")
    })))
  })

  test("plugin mounts a Plugin graph under root fiber", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const mount = yield* mountNative(ctx, AppLive, "app")

      expect(mount.name).toBe("app")
      const roots = yield* ctx.fiber.children
      expect(roots.map((c) => c.name)).toContain("app")
      expect(roots.some((c) => c === mount)).toBe(true)

      const children = yield* mount.children
      expect(children.map((c) => c.name).toSorted()).toEqual(["bot", "database", "logger"])
      for (const child of children) {
        expect(yield* child.status).toBe("Active")
      }

      expect((yield* ctx.serviceRegistry.get(Database)).query("x")).toBe("ok:x")
      expect((yield* ctx.serviceRegistry.get(BotTag)).ping()).toBe("ok:ping")
      // Proxy get falls through to Registry (same Plugin.service key)
      expect((ctx as any).bot.ping()).toBe("ok:ping")
    })))
  })

  test("on + emit delivers payload; disposer unregisters", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const hits: Array<unknown> = []

      const dispose = ctx.on("ready", (payload) => {
        hits.push(payload)
      })

      ctx.emit("ready", { ok: true })
      yield* Effect.sleep("20 millis")
      expect(hits).toEqual([{ ok: true }])

      dispose()
      ctx.emit("ready", { ok: false })
      yield* Effect.sleep("20 millis")
      expect(hits).toEqual([{ ok: true }])
    })))
  })

  test("on supports Promise-returning listeners", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const got = yield* Effect.promise(() =>
        new Promise<unknown>((resolve) => {
          ctx.on("ready", async (payload) => {
            await Promise.resolve()
            resolve(payload)
          })
          ctx.emit("ready", { async: true })
        })
      )
      expect(got).toEqual({ async: true })
    })))
  })

  test("serial stops on first bailed value (Cordis semantics)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const order: Array<string> = []

      ctx.on("ready", () => {
        order.push("a")
        return null
      })
      ctx.on("ready", () => {
        order.push("b")
        return "stop"
      })
      ctx.on("ready", () => {
        order.push("c")
        return "never"
      })

      const result = yield* Effect.promise(() => ctx.serial("ready", { ok: true }))
      expect(result).toBe("stop")
      expect(order).toEqual(["a", "b"])
    })))
  })

  test("serial returns undefined when nothing bails", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      ctx.on("ready", () => undefined)
      ctx.on("ready", () => false)
      const result = yield* Effect.promise(() => ctx.serial("ready", { ok: true }))
      expect(result).toBeUndefined()
    })))
  })

  test("bail is sync and stops on first bailed value", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const order: Array<string> = []

      ctx.on("ready", () => {
        order.push("a")
        return null
      })
      ctx.on("ready", () => {
        order.push("b")
        return "stop"
      })
      ctx.on("ready", () => {
        order.push("c")
        return "never"
      })

      const result = ctx.bail("ready", { ok: true })
      expect(result).toBe("stop")
      expect(order).toEqual(["a", "b"])
    })))
  })

  test("parallel waits for all listeners", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const hits = yield* Effect.sync(() => ({ n: 0 }))

      ctx.on("ready", async () => {
        await Effect.runPromise(Effect.sleep("15 millis"))
        hits.n += 1
      })
      ctx.on("ready", async () => {
        await Effect.runPromise(Effect.sleep("15 millis"))
        hits.n += 1
      })

      yield* Effect.promise(() => ctx.parallel("ready", { ok: true }))
      expect(hits.n).toBe(2)
    })))
  })

  test("waterfall wraps downstream return (Cordis onion)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make

      ctx.on("transform", (_payload, next) => next!() * 2)
      ctx.on("transform", (_payload, next) => next!() + 1)

      const result = ctx.waterfall("transform", 10, () => 100)
      expect(result).toBe(202)
    })))
  })

  test("waterfall vetoes when next is not called", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let innerHits = 0

      ctx.on("transform", () => "blocked")

      const result = ctx.waterfall("transform", "x", () => {
        innerHits += 1
        return "inner"
      })
      expect(result).toBe("blocked")
      expect(innerHits).toBe(0)
    })))
  })

  test("waterfall dies when next is called twice", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make

      ctx.on("transform", (_payload, next) => {
        next!()
        return next!()
      })

      expect(() => ctx.waterfall("transform", "x", () => "ok")).toThrow()
    })))
  })

  test("internal/plugin + internal/status fire for plugin mounts", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const plugins: Array<{ name: string; uid: number | null }> = []
      const statuses: Array<{ name: string; from: string; to: string }> = []

      ctx.on("internal/plugin", (fiber: Instance.Instance) => {
        plugins.push({ name: fiber.name, uid: getCordisUid(fiber) })
      })
      ctx.on("internal/status", (fiber: Instance.Instance, oldState: string) => {
        statuses.push({
          name: fiber.name,
          from: oldState,
          to: Effect.runSync(fiber.status)
        })
      })

      yield* Effect.promise(() => ctx.plugin({ name: "database", apply() {} }))
      yield* Effect.sleep("20 millis")

      expect(plugins.some((p) => p.name === "database" && p.uid !== null)).toBe(true)
      expect(statuses.some((s) => s.name === "database" && s.to === "Active")).toBe(true)
    })))
  })

  test("internal/plugin dispose clears uid; internal/status reaches Disposed", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const disposed: Array<{ name: string; uid: number | null }> = []
      const disposedStatuses: Array<string> = []

      ctx.on("internal/plugin", (fiber: Instance.Instance) => {
        if (getCordisUid(fiber) === null) {
          disposed.push({ name: fiber.name, uid: getCordisUid(fiber) })
        }
      })
      ctx.on("internal/status", (fiber: Instance.Instance, _old: string) => {
        if (Effect.runSync(fiber.status) === "Disposed") {
          disposedStatuses.push(fiber.name)
        }
      })

      yield* Instance.dispose(ctx.fiber)
      yield* Effect.sleep("20 millis")

      expect(disposed.some((d) => d.name === "root")).toBe(true)
      expect(disposedStatuses).toContain("root")
      expect(getCordisUid(ctx.fiber)).toBeNull()
      expect((ctx.fiber as { uid?: number | null }).uid).toBeNull()
    })))
  })
})
