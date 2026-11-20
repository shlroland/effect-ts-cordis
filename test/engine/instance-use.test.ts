/**
 * Cold-path Instance.use.
 *
 * Registry comes from Effect Context via Registry.layer / Registry.Registry.
 * use(graph) no longer takes an explicit registry argument.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { dispose } from "../../src/engine/Instance/internal/lifecycle.ts"
import { use } from "../../src/engine/Instance/internal/use.ts"
import { effect, Plugin, service } from "../../src/engine/Plugin/internal/core.ts"
import * as Registry from "../../src/engine/Registry/internal/core.ts"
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

const withRegistry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, Registry.layer) as Effect.Effect<A, E>

describe("Instance.use (cold path)", () => {
  test("mounts a provides-only node and registers it", () => {
    run(withRegistry(Effect.gen(function*() {
      const instance = yield* use(DatabaseLive, { name: "database" })
      const registry = yield* Registry.Registry

      expect(yield* instance.status).toBe("Active")
      const db = yield* registry.get(Database)
      expect(db.query("select 1")).toBe("ok:select 1")
    })))
  })

  test("mounts a composed graph once (provide order)", () => {
    run(withRegistry(Effect.gen(function*() {
      const instance = yield* use(AppLive, { name: "app" })
      const registry = yield* Registry.Registry

      expect(yield* instance.status).toBe("Active")
      expect((yield* registry.get(Database)).query("x")).toBe("ok:x")
      expect((yield* registry.get(BotTag)).ping()).toBe("ok:ping")
      expect((yield* registry.get(BotTag)).ready).toBe(true)
    })))
  })

  test("fails cold when a requirement is missing from Registry and graph", () => {
    run(withRegistry(Effect.gen(function*() {
      // BotLive alone still requires Database + Logger; neither is provided yet.
      const error = yield* Effect.flip(use(BotLive, { name: "bot" }))
      expect(error).toMatchObject({ _tag: "ServiceNotFound" })
    })))
  })

  test("creates one child Instance per graph node; dispose cascades", () => {
    run(withRegistry(Effect.gen(function*() {
      const root = yield* use(AppLive, { name: "app" })
      const children = yield* root.children
      expect(children.map((c) => c.name).toSorted()).toEqual(["bot", "database", "logger"])
      for (const child of children) {
        expect(yield* child.status).toBe("Active")
      }
      yield* dispose(root)
      expect(yield* root.status).toBe("Disposed")
      for (const child of children) {
        expect(yield* child.status).toBe("Disposed")
      }
    })))
  })
})
