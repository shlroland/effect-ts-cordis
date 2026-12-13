import { Effect, Ref, Schema } from "effect"
import assert from "node:assert/strict"
import * as Events from "../packages/core/src/engine/Events.ts"
import * as Instance from "../packages/core/src/engine/Instance.ts"
import * as MountSettings from "../packages/core/src/engine/MountSettings.ts"
import * as Plugin from "../packages/core/src/engine/Plugin.ts"
import * as Registry from "../packages/core/src/engine/Registry.ts"
import * as ServiceConfig from "../packages/core/src/engine/ServiceConfig.ts"
import * as App from "../packages/core/src/runtime/App.ts"
import { awaitStatus } from "./AwaitStatus.ts"
import { Bot, BotLive, Database, type DatabaseError, DatabaseLive } from "./NativePlugins.ts"

interface DemoEvents {
  readonly "bot/ping": Events.EventSpec<{ readonly realm: string }, DatabaseError>
}

const listenerName = "ping-listener"
const decodeConfig = Schema.decodeUnknownEffect(Schema.Struct({
  realm: Schema.String,
  label: Schema.String
}))

const demo = Effect.scoped(Effect.gen(function*() {
  const host = yield* App.launch(Plugin.mergeAll(), { name: "realm-demo" })
  const events = Events.typed<DemoEvents>(host.events)
  const replies = yield* Ref.make<ReadonlyArray<string>>([])

  const PingListener = Plugin.gen(function*() {
    const bot = yield* Bot
    const config = yield* ServiceConfig.ServiceConfig
    const { realm, label } = yield* decodeConfig(yield* config.get(listenerName))
    const events = yield* Events.as<DemoEvents>()

    yield* events.on(
      "bot/ping",
      Effect.fnUntraced(function*(payload) {
        if (payload.realm !== realm) return
        const result = yield* bot.ping()
        yield* Ref.update(replies, (values) => [...values, `${label}: ${result}`])
      })
    )
  }).pipe(Plugin.requires(Bot))

  const BotWithListener = Plugin.mergeAll(BotLive, PingListener)

  const mount = Effect.fnUntraced(function*(
    graph: Plugin.PluginGraph<unknown, unknown, unknown>,
    name: string,
    settings: MountSettings.MountSettings
  ) {
    return yield* Instance.use(graph, {
      name,
      settings,
      parent: host.root,
      events: host.events
    }).pipe(Effect.provideService(Registry.Registry, host.registry))
  })

  const mountRealm = Effect.fnUntraced(function*(realm: string, label: string) {
    const settings = MountSettings.intercept(
      MountSettings.isolate(
        MountSettings.isolate(host.mountSettings, Database.pluginKey, realm),
        Bot.pluginKey,
        realm
      ),
      listenerName,
      { realm, label }
    )
    const database = yield* mount(DatabaseLive, `${realm}-database`, settings)
    const consumers = yield* mount(BotWithListener, `${realm}-consumers`, settings)
    const [bot, listener] = yield* consumers.children
    assert(bot && listener)
    yield* awaitStatus(listener, "Active")
    return { settings, database, bot, listener }
  })

  const east = yield* mountRealm("east", "East office")
  const west = yield* mountRealm("west", "West office")
  const ping = (realm: string) => events.parallel("bot/ping", { realm }).pipe(Effect.timeout("5 seconds"))

  yield* ping("east")
  yield* ping("west")
  assert.deepEqual(yield* Ref.get(replies), ["East office: pong", "West office: pong"])
  yield* Effect.log("Both realms received a ping with their own configuration")

  yield* Instance.dispose(east.database)
  yield* awaitStatus(east.bot, "Pending")
  yield* awaitStatus(east.listener, "Pending")
  assert.equal(yield* west.bot.status, "Active")

  yield* ping("east")
  yield* ping("west")
  assert.deepEqual(yield* Ref.get(replies), ["East office: pong", "West office: pong", "West office: pong"])
  yield* Effect.log("East is waiting for Database. West still handles pings.")

  yield* mount(DatabaseLive, "east-replacement-database", east.settings)
  yield* awaitStatus(east.bot, "Active")
  yield* awaitStatus(east.listener, "Active")
  yield* ping("east")
  assert.deepEqual(yield* Ref.get(replies), [
    "East office: pong",
    "West office: pong",
    "West office: pong",
    "East office: pong"
  ])
  yield* Effect.log("East handled exactly one ping after Database returned")
}))

await Effect.runPromise(demo)
