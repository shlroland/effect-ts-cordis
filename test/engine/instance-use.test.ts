/**
 * Instance.use — cold (deps already in graph) and hot (wait for Registry provide).
 *
 * Registry comes from Effect Context via Registry.layer / Registry.Registry.
 * use returns immediately; readiness is observed via child status / Registry.get.
 */
import { describe, expect, test } from "bun:test"
import { Cause, Context, type Duration, Effect, Exit, Option, Ref, Scope } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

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

const inject = Plugin.dependencies({ Database, Logger })

const BotLive = Plugin.effect(BotTag, inject, function*($) {
  const db = yield* $.Database
  const log = yield* $.Logger
  log.info("bot boot")
  return {
    ready: true as const,
    ping: () => db.query("ping")
  } satisfies Bot
})

const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

const withRegistry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, Registry.layer) as Effect.Effect<A, E>

/** Poll until status matches; fail with TimeoutError instead of hanging the suite. */
const awaitStatus = (
  instance: Instance.Instance,
  want: Instance.InstanceStatus,
  within: Duration.Input = "500 millis"
) =>
  Effect.gen(function*() {
    while ((yield* instance.status) !== want) {
      yield* Effect.sleep("5 millis")
    }
  }).pipe(Effect.timeout(within))

const awaitActive = (instance: Instance.Instance) => awaitStatus(instance, "Active")

const awaitChildrenActive = (root: Instance.Instance) =>
  Effect.gen(function*() {
    const children = yield* root.children
    for (const child of children) {
      yield* awaitActive(child)
    }
  })

describe("Instance.use (cold path)", () => {
  test("mounts a provides-only node and registers it", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(DatabaseLive, { name: "database" })
      const registry = yield* Registry.Registry
      const child = (yield* root.children)[0]!

      yield* awaitActive(child)
      expect(yield* child.status).toBe("Active")
      const db = yield* registry.get(Database)
      expect(db.query("select 1")).toBe("ok:select 1")
    })))
  })

  test("mounts a composed graph once (provide order)", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(AppLive, { name: "app" })
      const registry = yield* Registry.Registry

      yield* awaitChildrenActive(root)
      expect((yield* registry.get(Database)).query("x")).toBe("ok:x")
      expect((yield* registry.get(BotTag)).ping()).toBe("ok:ping")
      expect((yield* registry.get(BotTag)).ready).toBe(true)
    })))
  })

  test("stays Pending when requirements are missing from Registry and graph", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(BotLive, { name: "bot" })
      const bot = (yield* root.children)[0]!
      expect(yield* bot.status).toBe("Pending")
    })))
  })

  test("creates one child Instance per graph node; dispose cascades", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(AppLive, { name: "app" })
      const children = yield* root.children
      expect(children.map((c) => c.name).toSorted()).toEqual(["bot", "database", "logger"])
      yield* awaitChildrenActive(root)
      for (const child of children) {
        expect(yield* child.status).toBe("Active")
      }
      yield* Instance.dispose(root)
      expect(yield* root.status).toBe("Disposed")
      for (const child of children) {
        expect(yield* child.status).toBe("Disposed")
      }
    })))
  })

  test("dispose closes siblings and the parent when a plugin finalizer dies", async () => {
    const failure = new Error("cleanup-boom")
    const cleanups: Array<string> = []
    const failing = Plugin.gen(function*() {
      yield* Effect.addFinalizer(() => Effect.die(failure))
    })
    const sibling = Plugin.gen(function*() {
      yield* Effect.addFinalizer(() => Effect.sync(() => cleanups.push("sibling")))
    })

    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(Plugin.merge(failing, sibling))
      const children = yield* root.children
      yield* awaitChildrenActive(root)
      yield* Scope.addFinalizer(root.scope, Effect.sync(() => cleanups.push("parent")))

      const exit = yield* Effect.exit(Instance.dispose(root))
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
      expect(cleanups).toEqual(["sibling", "parent"])
      expect(yield* Effect.forEach([root, ...children], (instance) => instance.status)).toEqual([
        "Disposed",
        "Disposed",
        "Disposed"
      ])
    })))
  })
})

describe("Instance.use (hot path)", () => {
  test("stays Pending until requirements are provided, then Active", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(BotLive, { name: "bot" })
      const registry = yield* Registry.Registry
      const bot = (yield* root.children)[0]!

      expect(yield* bot.status).toBe("Pending")
      yield* registry.provide(Database, { query: (sql) => `ok:${sql}` })
      yield* registry.provide(Logger, { info: () => undefined })
      yield* awaitActive(bot)
      expect(yield* bot.status).toBe("Active")
      expect((yield* registry.get(BotTag)).ping()).toBe("ok:ping")
    })))
  })

  test("unregister dependency -> Unloading -> Pending", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(BotLive, { name: "bot" })
      const registry = yield* Registry.Registry
      const bot = (yield* root.children)[0]!

      expect(yield* bot.status).toBe("Pending")

      yield* registry.provide(Database, { query: (sql) => `ok:${sql}` })
      yield* registry.provide(Logger, { info: () => undefined })
      yield* awaitActive(bot)

      yield* registry.unregister(Database)

      // Bounded wait: reds as TimeoutError if supervise never leaves Active.
      yield* awaitStatus(bot, "Pending")
      expect(yield* bot.status).toBe("Pending")

      const missing = yield* Effect.flip(registry.get(BotTag))
      expect(missing).toMatchObject({ _tag: "ServiceNotFound" })
    })))
  })

  test("re-provide dependency recovers Pending -> Active", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(BotLive, { name: "bot" })
      const registry = yield* Registry.Registry
      const bot = (yield* root.children)[0]!

      yield* registry.provide(Database, { query: (sql) => `ok:${sql}` })
      yield* registry.provide(Logger, { info: () => undefined })
      yield* awaitActive(bot)

      yield* registry.unregister(Database)
      yield* awaitStatus(bot, "Pending")

      yield* registry.provide(Database, { query: (sql) => `ok:${sql}` })
      yield* awaitActive(bot)
      expect((yield* registry.get(BotTag)).ping()).toBe("ok:ping")
    })))
  })

  test("Loading failure lands in Failed without registering provides", async () => {
    const Boom = Plugin.service("boom")<{ ok: true }>()
    const BoomLive = Plugin.effect(Boom, function*() {
      yield* Database
      return yield* Effect.fail({ _tag: "BootFailed" as const })
    }).pipe(Plugin.requires([Database]))

    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(BoomLive, { name: "boom" })
      const registry = yield* Registry.Registry
      const boom = (yield* root.children)[0]!

      expect(yield* boom.status).toBe("Pending")
      yield* registry.provide(Database, { query: (sql) => `ok:${sql}` })

      yield* awaitStatus(boom, "Failed")
      expect(yield* boom.status).toBe("Failed")

      const missing = yield* Effect.flip(registry.get(Boom))
      expect(missing).toMatchObject({ _tag: "ServiceNotFound" })
    })))
  })

  test("Pending exposes waitReason for missing requirements", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(BotLive, { name: "bot" })
      const bot = (yield* root.children)[0]!

      expect(yield* bot.status).toBe("Pending")
      // Supervise writes reason on the first Registry.changes tick — wait for it.
      const reason = yield* Effect.gen(function*() {
        while (true) {
          const current = yield* bot.waitReason
          if (Option.isSome(current)) return current
          yield* Effect.sleep("5 millis")
        }
      }).pipe(Effect.timeout("500 millis"))

      expect(Option.getOrThrow(reason)).toContain("database")
    })))
  })

  test("L-Unload: unregister waits for dependents; DB available during unload", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      // True iff Database vanished while Bot was still not Pending (violates L-Unload).
      const dbGoneWhileBotNotPending = yield* Ref.make(false)

      const ProbeBot = Plugin.service("probe-bot")<{ ready: true }>()
      const ProbeBotLive = Plugin.effect(ProbeBot, function*() {
        const db = yield* Database
        return { ready: true as const, ping: () => db.query("ping") }
      }).pipe(Plugin.requires([Database, Logger]))

      const root = yield* Instance.use(ProbeBotLive, { name: "probe" })
      const bot = (yield* root.children)[0]!

      yield* registry.provide(Database, { query: (sql: string) => `ok:${sql}` })
      yield* registry.provide(Logger, { info: () => undefined })
      yield* awaitActive(bot)

      yield* Effect.forkChild(Effect.gen(function*() {
        while ((yield* bot.status) !== "Pending" && (yield* bot.status) !== "Disposed") {
          const dbExit = yield* Effect.exit(registry.get(Database))
          const status = yield* bot.status
          if (Exit.isFailure(dbExit) && status !== "Pending") {
            yield* Ref.set(dbGoneWhileBotNotPending, true)
          }
          yield* Effect.yieldNow
        }
      }))

      yield* registry.unregister(Database)
      yield* awaitStatus(bot, "Pending")

      expect(yield* bot.status).toBe("Pending")
      // True L-Unload: Database must stay until Bot has left Active/Unloading.
      expect(yield* Ref.get(dbGoneWhileBotNotPending)).toBe(false)

      const missing = yield* Effect.flip(registry.get(Database))
      expect(missing).toMatchObject({ _tag: "ServiceNotFound" })
    })))
  })

  test("Scope finalizer runs when Instance unloads after deps are lost", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const finalized = yield* Ref.make(false)

      const Probe = Plugin.service("scoped-probe")<{ ready: true }>()
      const ProbeLive = Plugin.effect(Probe, function*() {
        yield* Database
        yield* Effect.addFinalizer(() => Ref.set(finalized, true))
        return { ready: true as const }
      }).pipe(Plugin.requires([Database]))

      const root = yield* Instance.use(ProbeLive, { name: "scoped-probe" })
      const child = (yield* root.children)[0]!

      yield* registry.provide(Database, { query: (sql: string) => `ok:${sql}` })
      yield* awaitActive(child)

      yield* registry.unregister(Database)
      yield* awaitStatus(child, "Pending")

      expect(yield* Ref.get(finalized)).toBe(true)
    })))
  })
})

describe("Instance.use (committed view / inertia)", () => {
  test("replacing a required service reloads Active plugin onto the new impl", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const root = yield* Instance.use(BotLive, { name: "bot" })
      const registry = yield* Registry.Registry
      const bot = (yield* root.children)[0]!

      const dbV1: Db = { query: (sql) => `v1:${sql}` }
      const dbV2: Db = { query: (sql) => `v2:${sql}` }

      yield* registry.provide(Database, dbV1)
      yield* registry.provide(Logger, { info: () => undefined })
      yield* awaitActive(bot)
      expect((yield* registry.get(BotTag)).ping()).toBe("v1:ping")

      // Cordis: replace = withdraw then provide (no in-place overwrite).
      yield* registry.unregister(Database)
      yield* awaitStatus(bot, "Pending")
      yield* registry.provide(Database, dbV2)

      // BotTag is provided at end of load while status is still Loading; wait for Active.
      yield* awaitActive(bot)
      const ping = (yield* registry.get(BotTag)).ping()
      expect(ping).toBe("v2:ping")
      expect(yield* bot.status).toBe("Active")
    })))
  })

  test("Failed retries Loading after Registry epoch advances", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const boots = yield* Ref.make(0)

      const Flaky = Plugin.service("flaky")<{ ok: true }>()
      const FlakyLive = Plugin.effect(Flaky, function*() {
        yield* Database
        const n = yield* Ref.updateAndGet(boots, (x) => x + 1)
        if (n < 2) {
          return yield* Effect.fail({ _tag: "BootFailed" as const })
        }
        return { ok: true as const }
      }).pipe(Plugin.requires([Database]))

      const root = yield* Instance.use(FlakyLive, { name: "flaky" })
      const child = (yield* root.children)[0]!

      const dbV1: Db = { query: (sql) => `v1:${sql}` }
      yield* registry.provide(Database, dbV1)
      yield* awaitStatus(child, "Failed")
      expect(yield* child.status).toBe("Failed")
      expect(yield* Ref.get(boots)).toBe(1)

      // Withdraw + re-provide bumps Registry epoch → Failed retries Loading → Active.
      yield* registry.unregister(Database)
      yield* registry.provide(Database, { query: (sql) => `v2:${sql}` })
      yield* awaitActive(child)
      expect(yield* Ref.get(boots)).toBe(2)
      expect(yield* registry.get(Flaky)).toEqual({ ok: true })
    })))
  })
})

test("a rebuilt graph sees the host service while it waits for a dynamic dependency", async () => {
  class Host extends Context.Service<Host, { prefix: string }>()("test/host") {}
  const Result = Plugin.service("result")<string>()
  const graph = Plugin.effect(Result, function*() {
    const host = yield* Host
    const db = yield* Database
    return host.prefix + db.query("ping")
  }).pipe(Plugin.requires(Database))
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const root = yield* Effect.acquireRelease(
        Instance.use(Plugin.makeGraph(graph.nodes)),
        Instance.dispose
      )
      const child = (yield* root.children)[0]!
      expect(yield* child.status).toBe("Pending")
      yield* registry.provide(Database, { query: (sql: string) => sql })
      yield* awaitActive(child)
      expect(yield* registry.get(Result)).toBe("host:ping")
    })).pipe(Effect.provide(Registry.layer), Effect.provideService(Host, { prefix: "host:" }))
  )
})
