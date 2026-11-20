/**
 * Cold-path Instance.use (homework / red tests).
 *
 * Scope for this slice:
 * - requirements already satisfiable from Registry **or** earlier nodes in the same graph
 * - no Pending-wait / notify / unload yet
 * - Registry keys are Context / Plugin.service tags (`registry.get(Database)`)
 *
 * Suggested signature (implement in src/engine/Instance):
 *
 *   use(
 *     registry: Registry,
 *     graph: PluginGraph<any, any, any, any>,
 *     options?: { readonly name?: string }
 *   ): Effect.Effect<Instance, ServiceNotFound | IllegalInstanceTransition | E>
 *
 * Returns the root Instance so the test can assert status.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { use } from "../../src/engine/Instance/internal/use.ts"
import { effect, Plugin, service } from "../../src/engine/Plugin/internal/core.ts"
import { createRegistry } from "../../src/engine/registry.ts"
import { run } from "../utils/run.ts"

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

const Database = service<Db>("database")
const Logger = service<Log>("logger")
const BotTag = service<Bot>("bot")

const DatabaseLive = effect(Database, function*() {
  return { query: (sql: string) => `ok:${sql}` } satisfies Db
})

const LoggerLive = effect(Logger, function*() {
  return { info: (_msg: string) => undefined } satisfies Log
})

const BotLive = effect(BotTag, function*() {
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

describe("Instance.use (cold path)", () => {
  test("mounts a provides-only node and registers it", () => {
    run(Effect.gen(function*() {
      const registry = yield* createRegistry()
      const instance = yield* use(registry, DatabaseLive, { name: "database" })

      expect(yield* instance.status).toBe("Active")
      const db = yield* registry.get(Database)
      expect(db.query("select 1")).toBe("ok:select 1")
    }))
  })

  test("mounts a composed graph once (provide order)", () => {
    run(Effect.gen(function*() {
      const registry = yield* createRegistry()
      const instance = yield* use(registry, AppLive, { name: "app" })

      expect(yield* instance.status).toBe("Active")
      expect((yield* registry.get(Database)).query("x")).toBe("ok:x")
      expect((yield* registry.get(BotTag)).ping()).toBe("ok:ping")
      expect((yield* registry.get(BotTag)).ready).toBe(true)
    }))
  })

  test("fails cold when a requirement is missing from Registry and graph", () => {
    run(Effect.gen(function*() {
      const registry = yield* createRegistry()
      // BotLive alone still requires Database + Logger; neither is provided yet.
      const error = yield* Effect.flip(use(registry, BotLive, { name: "bot" }))
      expect(error).toMatchObject({ _tag: "ServiceNotFound" })
      // Root should not be left Active after a failed cold mount.
      // (Exact status — Failed vs still Pending — is up to your implementation;
      //  just don't claim Active.)
    }))
  })
})
