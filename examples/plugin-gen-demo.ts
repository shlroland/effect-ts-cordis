/**
 * End-to-end native bootstrap: Plugin graph → App.launch → Registry.get.
 *
 * Run: bun examples/plugin-gen-demo.ts
 */
import { Effect } from "effect"
import * as Plugin from "../src/engine/Plugin.ts"
import * as App from "../src/runtime/App.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

const Database = Plugin.service<Db>("database")
const Logger = Plugin.service<Log>("logger")
const Bot = Plugin.service<{ ready: true }>("bot")

const DatabaseLive = Plugin.effect(Database, function*() {
  return { query: (sql: string) => `ok:${sql}` }
})

const LoggerLive = Plugin.effect(Logger, function*() {
  return {
    info: (msg: string) => {
      void msg
    }
  }
})

const inject = Plugin.dependencies({ Database, Logger })

const BotLive = Plugin.effect(Bot, inject, function*($) {
  yield* Effect.log("bot starting")
  const db = yield* $.Database
  const log = yield* $.Logger
  log.info(db.query("select 1"))
  return { ready: true as const }
})

const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

const demo = Effect.scoped(Effect.gen(function*() {
  const { root, registry } = yield* App.launch(AppLive, { name: "demo" })
  const bot = yield* registry.get(Bot)
  yield* Effect.log(`launched root=${root.name} bot.ready=${bot.ready}`)

  const children = yield* root.children
  const statuses: Array<string> = []
  for (const child of children) {
    statuses.push(`${child.name}=${yield* child.status}`)
  }
  yield* Effect.log(`children: ${statuses.join(", ")}`)
}))

Effect.runPromise(demo)
