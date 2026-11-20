/**
 * Compile-only cover / Listed checks for Plugin.gen / effect / requires.
 * Loaded by `tsc --noEmit`; not executed by bun test.
 */
import { Context, Effect, Layer } from "effect"
import { effect, gen, Plugin, requires, service } from "../../src/engine/Plugin/internal/core.ts"
import type { PluginGraph } from "../../src/engine/Plugin/internal/graph.ts"
import type { Uncovered } from "../../src/engine/Plugin/internal/service.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

/** Bare Effect Context service — may appear in R, never in Plugin Listed. */
interface Cfg {
  readonly port: number
}

const Database = service<Db>("database")
const Logger = service<Log>("logger")
const Config = Context.Service<Cfg>("config")
const ConfigLive = Layer.succeed(Config, { port: 8080 })

// Immediate: covered R ⊆ Ids
gen([Database, Logger], function*() {
  yield* Effect.log("boot")
  yield* Database
  yield* Logger
  return "ok" as const
})

// Immediate: extra requires allowed under cover
gen([Database, Logger], function*() {
  yield* Database
  return "ok" as const
})

// @ts-expect-error immediate cover: Database used but empty requires claims none
gen([], function*() {
  yield* Database
  return "ok" as const
})

// @ts-expect-error immediate cover: Logger missing from requires
gen([Database], function*() {
  yield* Database
  yield* Logger
  return "ok" as const
})

// Deferred: body may owe R; Listed starts as never
const deferred = gen(function*() {
  yield* Database
  yield* Logger
  return "ok" as const
})

type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

type DeferredUncovered = Uncovered<
  typeof deferred extends PluginGraph<any, any, infer R, infer _L> ? R : never,
  typeof deferred extends PluginGraph<any, any, any, infer L> ? L : never
>
true satisfies Eq<DeferredUncovered, Db | Log>

const paid = deferred.pipe(Plugin.requires(Database), Plugin.requires(Logger))
type PaidUncovered = Uncovered<
  typeof paid extends PluginGraph<any, any, infer R, infer _L> ? R : never,
  typeof paid extends PluginGraph<any, any, any, infer L> ? L : never
>
true satisfies Eq<PaidUncovered, never>

effect(Database, [Logger], function*() {
  yield* Logger
  return { query: (sql: string) => sql }
})

// @ts-expect-error immediate cover: Logger required by body but omitted
effect(Database, [], function*() {
  yield* Logger
  return { query: (sql: string) => sql }
})

// Deferred effect is allowed without listing Logger yet
effect(Database, function*() {
  yield* Logger
  return { query: (sql: string) => sql }
}).pipe(requires(Logger))

const DatabaseLive = effect(Database, function*() {
  return { query: (sql: string) => sql }
})
const LoggerLive = effect(Logger, function*() {
  return { info: (_msg: string) => undefined }
})
const Bot = service<{ ready: true }>("bot")
const BotLive = effect(Bot, function*() {
  yield* Database
  yield* Logger
  return { ready: true as const }
}).pipe(Plugin.requires([Database, Logger]))

const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

type AppListed = typeof AppLive extends PluginGraph<any, any, any, infer L> ? L : never
type AppR = typeof AppLive extends PluginGraph<any, any, infer R, any> ? R : never
true satisfies Eq<AppListed, never>
true satisfies Eq<AppR, never>

// ---------------------------------------------------------------------------
// Listed ≠ R: ambient Effect Layer / Context.Service occupies R only
// ---------------------------------------------------------------------------

const mixed = gen(function*() {
  const db = yield* Database
  const cfg = yield* Config
  return `${cfg.port}:${db.query("x")}`
}).pipe(Plugin.requires(Database))

type MixedL = typeof mixed extends PluginGraph<any, any, any, infer L> ? L : never
type MixedR = typeof mixed extends PluginGraph<any, any, infer R, any> ? R : never
type MixedUncovered = Uncovered<MixedR, MixedL>

// Listed is only the Plugin hot-load declaration; Config stays in R / Uncovered
true satisfies Eq<MixedL, Db>
true satisfies Eq<MixedR, Db | Cfg>
true satisfies Eq<MixedUncovered, Cfg>
// Explicitly not equal:
true satisfies Eq<Eq<MixedL, MixedR>, false>

// Plugin.provide clears Plugin-shaped debt from both R and Listed; ambient R remains
const mixedAfterPluginProvide = mixed.pipe(Plugin.provide(DatabaseLive))
type MixedAfterPL = typeof mixedAfterPluginProvide extends PluginGraph<any, any, any, infer L> ? L : never
type MixedAfterPR = typeof mixedAfterPluginProvide extends PluginGraph<any, any, infer R, any> ? R : never
true satisfies Eq<MixedAfterPL, never>
true satisfies Eq<MixedAfterPR, Cfg>

// Effect.provide(Layer) on the node effect clears ambient R without touching Listed
const afterEffectProvide = mixed.nodes[0]!.effect.pipe(Effect.provide(ConfigLive))
type AfterEffectProvideR = Effect.Services<typeof afterEffectProvide>
true satisfies Eq<AfterEffectProvideR, Db>
// Graph Listed unchanged (still Db) — provide was Effect-level, not Plugin.requires/provide
true satisfies Eq<MixedL, Db>

const afterBoth = afterEffectProvide.pipe(
  Effect.provideService(Database, { query: (sql: string) => sql })
)
true satisfies Eq<Effect.Services<typeof afterBoth>, never>

// Immediate cover still forbids ambient R that isn't in the Plugin requires list
// @ts-expect-error Config is in R but cannot be covered by Plugin.service requires
gen([Database], function*() {
  yield* Database
  yield* Config
  return "x"
})
