import { Effect } from "effect"
import assert from "node:assert/strict"
import * as Context from "../packages/core/src/bridge/Context.ts"
import * as Instance from "../packages/core/src/engine/Instance.ts"
import * as Plugin from "../packages/core/src/engine/Plugin.ts"
import * as Registry from "../packages/core/src/engine/Registry.ts"
import * as App from "../packages/core/src/runtime/App.ts"
import { awaitStatus } from "./AwaitStatus.ts"
import { Bot, BotLive, Database } from "./NativePlugins.ts"

const BotStatus = Plugin.service("bot-status")<{ readonly reply: string }>()
const BotStatusLive = Plugin.effect(BotStatus, [Bot], function*() {
  const bot = yield* Bot
  return { reply: yield* bot.ping() }
})

const legacyDatabase = (reply: string) => (ctx: Context.Context) => {
  ctx.provide(Database.pluginKey, Database.of({ query: () => Effect.succeed(reply) }))
}

const demo = Effect.scoped(Effect.gen(function*() {
  const host = yield* App.launch(Plugin.mergeAll(), { name: "mixed-demo" })
  const ctx = yield* Context.from(host)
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
