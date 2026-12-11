/**
 * Instance.use + EngineContext.isolate — S3 realm wiring.
 *
 * Assert status only: Bot provides still land on DefaultRealm unless also isolated,
 * so two trees must not be distinguished via Registry.get(BotTag).
 */
import { describe, expect, test } from "bun:test"
import { type Duration, Effect } from "effect"
import * as EngineContext from "../../packages/core/src/engine/EngineContext.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

const Database = Plugin.service("database")<Db>()
const Logger = Plugin.service("logger")<Log>()

// Status-only probe: no Registry provides — two trees would otherwise collide on
// DefaultRealm `bot` now that duplicate provide is rejected (Cordis parity).
const BotLive = Plugin.gen([Database, Logger], function*() {
  const db = yield* Database
  const log = yield* Logger
  log.info("bot boot")
  return {
    ready: true as const,
    ping: () => db.query("ping")
  }
})

const withRegistry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, Registry.layer) as Effect.Effect<A, E>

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

describe("Instance.use (isolate)", () => {
  test("providing Database into ctxA realm activates only the Bot mounted on ctxA", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const rootCtx = EngineContext.make()
      const ctxA = EngineContext.isolate(rootCtx, "database")
      const ctxB = EngineContext.isolate(rootCtx, "database")

      const rootA = yield* Instance.use(BotLive, { name: "bot-a", context: ctxA })
      const rootB = yield* Instance.use(BotLive, { name: "bot-b", context: ctxB })
      const botA = (yield* rootA.children)[0]!
      const botB = (yield* rootB.children)[0]!

      expect(yield* botA.status).toBe("Pending")
      expect(yield* botB.status).toBe("Pending")

      // Logger is not isolated → DefaultRealm (shared). Database only into A's room.
      yield* registry.provide(Logger, { info: () => undefined })
      yield* registry.provide(
        Database,
        { query: (sql: string) => `a:${sql}` },
        EngineContext.realmFor(ctxA, "database")
      )

      yield* awaitActive(botA)
      expect(yield* botA.status).toBe("Active")
      // B must still wait on its own database realm.
      expect(yield* botB.status).toBe("Pending")
    })))
  })

  test("providing Database into ctxB realm then activates the Bot mounted on ctxB", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const rootCtx = EngineContext.make()
      const ctxA = EngineContext.isolate(rootCtx, "database")
      const ctxB = EngineContext.isolate(rootCtx, "database")

      const rootA = yield* Instance.use(BotLive, { name: "bot-a", context: ctxA })
      const rootB = yield* Instance.use(BotLive, { name: "bot-b", context: ctxB })
      const botA = (yield* rootA.children)[0]!
      const botB = (yield* rootB.children)[0]!

      yield* registry.provide(Logger, { info: () => undefined })
      yield* registry.provide(
        Database,
        { query: (sql: string) => `a:${sql}` },
        EngineContext.realmFor(ctxA, "database")
      )
      yield* awaitActive(botA)
      expect(yield* botB.status).toBe("Pending")

      yield* registry.provide(
        Database,
        { query: (sql: string) => `b:${sql}` },
        EngineContext.realmFor(ctxB, "database")
      )
      yield* awaitActive(botB)
      expect(yield* botB.status).toBe("Active")
    })))
  })
})
