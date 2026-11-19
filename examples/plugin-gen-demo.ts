/**
 * Minimal demo: Plugin.gen as a wrapper around Effect.gen that probes
 * `yield* Plugin.service(...)` at definition time to build `requirements`.
 *
 * Run: bun examples/plugin-gen-demo.ts
 */
import { Context, Effect } from "effect"

const PluginServiceBrand: unique symbol = Symbol.for(
  "effect-ts-cordis/PluginService"
)

type PluginService<Shape> = Context.Service<Shape, Shape> & {
  readonly [PluginServiceBrand]: true
  readonly pluginKey: string
}

const isPluginService = (value: unknown): value is PluginService<unknown> =>
  (typeof value === "object" || typeof value === "function")
  && value !== null
  && PluginServiceBrand in value

/** Brand a Context.Service so Plugin.gen can recognize `yield* Database`. */
export const service = <Shape>(key: string): PluginService<Shape> => {
  const tag = Context.Service<Shape>(key)
  return Object.assign(tag, {
    [PluginServiceBrand]: true as const,
    pluginKey: key
  })
}

export interface Plugin<A, E = never, R = never> {
  readonly requirements: ReadonlyArray<PluginService<unknown>>
  readonly effect: Effect.Effect<A, E, R>
}

/**
 * Wrap Effect.gen: probe the generator once with stubs, record branded
 * services, then keep a normal Effect.gen for the real run.
 *
 * Type signature mirrors Effect.gen so A / E / R are inferred from yields
 * via Effect.Error / Effect.Services (no hand-rolled extractors).
 */
export const gen = <Eff extends Effect.Effect<any, any, any>, AEff>(
  f: () => Generator<Eff, AEff, never>
): Plugin<AEff, Effect.Error<Eff>, Effect.Services<Eff>> => {
  const requirements: Array<PluginService<unknown>> = []
  const seen = new Set<PluginService<unknown>>()

  // --- probe phase (definition time) ---
  const iterator = f()
  let step = iterator.next()
  while (!step.done) {
    const yielded = step.value
    if (isPluginService(yielded)) {
      if (!seen.has(yielded)) {
        seen.add(yielded)
        requirements.push(yielded)
      }
      // Feed a stub so the generator can continue without real services.
      step = iterator.next(stubFor() as never)
      continue
    }
    throw new Error(
      `Plugin.gen probe: yielded a non-Plugin.service value. `
        + `Only yield* Plugin.service(...) during dependency declaration `
        + `(or call Plugin.requires for dynamic deps). Got: ${describe(yielded)}`
    )
  }

  // --- real effect (run later, when Instance has provided services) ---
  // Effect.gen uses a never-safe tuple extract; Effect.Error/Services are the
  // public helpers and are equivalent for normal Eff unions (cast bridges never).
  return {
    requirements,
    effect: Effect.gen(f) as Effect.Effect<
      AEff,
      Effect.Error<Eff>,
      Effect.Services<Eff>
    >
  }
}

const stubFor = (): unknown => {
  const stub: unknown = new Proxy(function() {}, {
    get: () => stubFor(),
    apply: () => stubFor()
  })
  return stub
}

const describe = (value: unknown): string => {
  if (value === null || value === undefined) return String(value)
  if (
    (typeof value === "object" || typeof value === "function") && value !== null
    && "key" in value
  ) {
    return `Service(${String((value as { key: unknown }).key)})`
  }
  return Object.prototype.toString.call(value)
}

// ---------------------------------------------------------------------------
// Demo usage
// ---------------------------------------------------------------------------

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

const Database = service<Db>("database")
const Logger = service<Log>("logger")

const BotLive = gen(function*() {
  const db = yield* Database
  const log = yield* Logger
  log.info(db.query("select 1"))
  return "bot-ready" as const
})

// Hover BotLive / BotLive.effect: R should be Db | Log (not never)
type _BotR = Effect.Services<typeof BotLive.effect>
const _assertR: _BotR = null as unknown as Db | Log
void _assertR

const demo = Effect.gen(function*() {
  yield* Effect.log(
    `requirements: ${BotLive.requirements.map((s) => s.pluginKey).join(", ")}`
  )

  const logs: Array<string> = []
  const result = yield* BotLive.effect.pipe(
    Effect.provideService(Database, {
      query: (sql) => `ok:${sql}`
    }),
    Effect.provideService(Logger, {
      info: (msg) => {
        logs.push(msg)
      }
    })
  )

  for (const msg of logs) {
    yield* Effect.log(`[log] ${msg}`)
  }
  yield* Effect.log(`result: ${result}`)
})

Effect.runPromise(demo)
