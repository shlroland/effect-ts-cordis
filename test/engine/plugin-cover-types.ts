/**
 * Compile-only PluginGraph Provides / E / R checks.
 * Loaded by `tsc --noEmit`; not executed by bun test.
 */
import { Context, Effect, Layer } from "effect"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

/** Bare Effect Context service — occupies graph R, not value-level Plugin requires alone. */
interface Cfg {
  readonly port: number
}

const Database = Plugin.service<Db>("database")
const Logger = Plugin.service<Log>("logger")
const Config = Context.Service<Cfg>("config")
const ConfigLive = Layer.succeed(Config, { port: 8080 })

type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

// Immediate: covered R ⊆ Ids
Plugin.gen([Database, Logger], function*() {
  yield* Effect.log("boot")
  yield* Database
  yield* Logger
  return "ok" as const
})

// Immediate: extra requires allowed under cover
Plugin.gen([Database, Logger], function*() {
  yield* Database
  return "ok" as const
})

// @ts-expect-error immediate cover: Database used but empty requires claims none
Plugin.gen([], function*() {
  yield* Database
  return "ok" as const
})

// @ts-expect-error immediate cover: Logger missing from requires
Plugin.gen([Database], function*() {
  yield* Database
  yield* Logger
  return "ok" as const
})

// Deferred: R comes from body; requires is value-only
const deferred = Plugin.gen(function*() {
  yield* Database
  yield* Logger
  return "ok" as const
})
type DeferredR = typeof deferred extends Plugin.PluginGraph<any, any, infer R> ? R : never
type DeferredP = typeof deferred extends Plugin.PluginGraph<infer P, any, any> ? P : never
true satisfies Eq<DeferredR, Db | Log>
true satisfies Eq<DeferredP, never>

const paid = deferred.pipe(Plugin.requires(Database), Plugin.requires(Logger))
type PaidR = typeof paid extends Plugin.PluginGraph<any, any, infer R> ? R : never
// requires does not shrink R — still Db | Log until Plugin.provide / Effect.provide
true satisfies Eq<PaidR, Db | Log>

Plugin.effect(Database, [Logger], function*() {
  yield* Logger
  return { query: (sql: string) => sql }
})

// @ts-expect-error immediate cover: Logger required by body but omitted
Plugin.effect(Database, [], function*() {
  yield* Logger
  return { query: (sql: string) => sql }
})

Plugin.effect(Database, function*() {
  yield* Logger
  return { query: (sql: string) => sql }
}).pipe(Plugin.requires(Logger))

const DatabaseLive = Plugin.effect(Database, function*() {
  return { query: (sql: string) => sql }
})
const LoggerLive = Plugin.effect(Logger, function*() {
  return { info: (_msg: string) => undefined }
})
const Bot = Plugin.service<{ ready: true }>("bot")
const inject = Plugin.dependencies({ Database }).pipe(
  (deps) => Plugin.dependencies({ Database: deps.Database, Logger })
)
true satisfies Eq<Plugin.IdentifiersOfInput<typeof inject>, Db | Log>
const BotLive = Plugin.effect(Bot, inject, function*($) {
  true satisfies Eq<typeof $.Database, typeof Database>
  yield* $.Database
  yield* $.Logger
  return { ready: true as const }
})

const injected = Plugin.gen(inject, function*($) {
  true satisfies Eq<typeof $.Logger, typeof Logger>
  yield* $.Logger
  yield* Config
})
type InjectedR = typeof injected extends Plugin.PluginGraph<never, never, infer R> ? R : never
true satisfies Eq<InjectedR, Log | Cfg>

const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

type AppProvides = typeof AppLive extends Plugin.PluginGraph<infer P, any, any> ? P : never
type AppR = typeof AppLive extends Plugin.PluginGraph<any, any, infer R> ? R : never
true satisfies Eq<AppProvides, Db | Log | { ready: true }>
true satisfies Eq<AppR, never>

// Ambient Config stays in R until Effect.provide; Plugin.provide only clears Plugin Provides
const mixed = Plugin.gen(function*() {
  const db = yield* Database
  const cfg = yield* Config
  return `${cfg.port}:${db.query("x")}`
}).pipe(Plugin.requires(Database))

type MixedR = typeof mixed extends Plugin.PluginGraph<any, any, infer R> ? R : never
true satisfies Eq<MixedR, Db | Cfg>

const mixedAfterPluginProvide = mixed.pipe(Plugin.provide(DatabaseLive))
type MixedAfterP = typeof mixedAfterPluginProvide extends Plugin.PluginGraph<infer P, any, any> ? P : never
type MixedAfterR = typeof mixedAfterPluginProvide extends Plugin.PluginGraph<any, any, infer R> ? R : never
true satisfies Eq<MixedAfterP, Db>
true satisfies Eq<MixedAfterR, Cfg>

const afterEffectProvide = mixed.nodes[0]!.effect.pipe(Effect.provide(ConfigLive))
type AfterEffectProvideR = Effect.Services<typeof afterEffectProvide>
true satisfies Eq<AfterEffectProvideR, Db>

// @ts-expect-error Config is in R but cannot be covered by Plugin.service requires alone
Plugin.gen([Database], function*() {
  yield* Database
  yield* Config
  return "x"
})
