/**
 * Minimal demo: explicit Plugin requires + normal Effect.gen body.
 *
 * Run: bun examples/plugin-gen-demo.ts
 */
import { Effect } from "effect"
import { gen, Plugin, service } from "../src/engine/plugin/internal/core.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

const Database = service<Db>("database")
const Logger = service<Log>("logger")
const Bot = service<{ ready: true }>("bot")

const DatabaseLive = Plugin.effect(Database, [], function*() {
  return { query: (sql: string) => `ok:${sql}` }
})

const LoggerLive = Plugin.effect(Logger, [], function*() {
  return {
    info: (_msg: string) => undefined
  }
})

const BotLive = Plugin.effect(Bot, [Database, Logger], function*() {
  // Ordinary Effect APIs are fine — requires are explicit, not probed.
  yield* Effect.log("bot starting")
  const db = yield* Database
  const log = yield* Logger
  log.info(db.query("select 1"))
  return { ready: true as const }
})

const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

const orphan = gen([Database], function*() {
  const db = yield* Database
  return db.query("x")
})

const demo = Effect.gen(function*() {
  yield* Effect.log(
    `BotLive requires: ${BotLive.nodes[0]!.requirements.map((s) => s.pluginKey).join(", ")}`
  )
  yield* Effect.log(
    `AppLive nodes: ${AppLive.nodes.map((n) => n.provides[0]?.pluginKey ?? "anon").join(" → ")}`
  )
  yield* Effect.log(
    `orphan requires: ${orphan.nodes[0]!.requirements.map((s) => s.pluginKey).join(", ")}`
  )
})

Effect.runPromise(demo)
