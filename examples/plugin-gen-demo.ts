import { Effect } from "effect"
import assert from "node:assert/strict"
import * as Plugin from "../packages/core/src/engine/Plugin.ts"
import * as App from "../packages/core/src/runtime/App.ts"
import { Bot, BotLive, DatabaseLive } from "./NativePlugins.ts"

const AppLive = BotLive.pipe(Plugin.provide(DatabaseLive))

const demo = Effect.gen(function*() {
  const bot = yield* Effect.scoped(Effect.gen(function*() {
    const { registry } = yield* App.launch(AppLive, { name: "native-bot" })
    const bot = yield* registry.get(Bot)
    const result = yield* bot.ping()
    assert.equal(result, "pong")
    yield* Effect.log(`Bot.ping() → ${result}`)
    return bot
  }))

  // The retained service still refers to the connection that its Scope closed.
  const error = yield* Effect.flip(bot.ping())
  assert.equal(error.operation, "query")
  assert.match(String(error.cause), /closed/i)
  yield* Effect.log("SQLite connection closed on Scope exit")
})

await Effect.runPromise(demo)
