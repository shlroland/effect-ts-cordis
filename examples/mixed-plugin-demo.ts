import { Plugin } from "@etsc/bun-plugin/auto"
import { App, Cordis, Instance, Registry } from "@etsc/core"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { awaitStatus } from "./AwaitStatus.ts"
import { Bot, BotLive, Database } from "./NativePlugins.ts"

const BotStatus = Plugin.service("bot-status")<{ readonly reply: string }>()
const BotStatusLive = Plugin.effect(BotStatus, function*() {
  const bot = yield* Bot
  return { reply: yield* bot.ping() }
})

const legacyDatabase = (reply: string) => (ctx: Cordis.Context) => {
  const database: typeof Database.Service = { query: () => Effect.succeed(reply) }
  ctx.provide(Database.pluginKey, database)
}

const demo = Effect.scoped(Effect.gen(function*() {
  const host = yield* App.launch(Plugin.mergeAll(), { name: "mixed-demo" })
  const ctx = yield* Cordis.Context.from(host)
  const native = yield* Instance.use(BotStatusLive.pipe(Plugin.provide(BotLive)), {
    parent: host.root,
    settings: host.mountSettings,
    events: host.events
  }).pipe(Effect.provideService(Registry.Registry, host.registry))
  const [bot] = yield* native.children
  assert(bot)
  yield* awaitStatus(bot, "Pending")

  const display = ctx.inject([BotStatus.pluginKey], (ctx) => {
    const status = ctx.get(BotStatus.pluginKey)
    assert(status && typeof status === "object" && "reply" in status && typeof status.reply === "string")
    ctx.provide("legacy-display", status.reply)
  })

  const database = ctx.plugin(legacyDatabase("first database"))
  yield* awaitStatus(display, "Active")
  assert.equal(ctx.get("legacy-display"), "first database")
  yield* Effect.log("Native Bot read the Cordis Database and Cordis displayed its reply")

  yield* Effect.promise(() => database.dispose())
  yield* awaitStatus(bot, "Pending")
  yield* awaitStatus(display, "Pending")
  assert.equal(ctx.get("legacy-display"), undefined)

  ctx.plugin(legacyDatabase("replacement database"))
  yield* awaitStatus(display, "Active")
  assert.equal(ctx.get("legacy-display"), "replacement database")
  yield* Effect.log("Replacing the Cordis Database refreshed the reply in both plugin systems")
}))

await Effect.runPromise(demo)
