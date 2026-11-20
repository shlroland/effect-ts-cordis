import { Context, Effect, Schema } from "effect"

const PluginServiceBrand: unique symbol = Symbol.for("effect-ts-cordis/PluginService")

export type PluginService<Shape> = Context.Service<Shape, Shape> & {
  readonly [PluginServiceBrand]: true
  readonly pluginKey: string // 与 Registry 的 name 对齐，如 "database"
}

/** Brand a Context.Service so Plugin.gen can recognize `yield* Database`. */
export const service = <Shape>(key: string): PluginService<Shape> => {
  const tag = Context.Service<Shape>(key)
  return Object.assign(tag, {
    [PluginServiceBrand]: true as const,
    pluginKey: key
  })
}

export const isPluginService = <Shape>(service: unknown): service is PluginService<Shape> =>
  (typeof service === "object" || typeof service === "function")
  && service !== null
  && PluginServiceBrand in service

export class InvalidPluginProbeYield extends Schema.TaggedError<InvalidPluginProbeYield>()("InvalidPluginProbeYield", {
  description: Schema.String
}) {}

/** 用于生成一个占位实现的代理对象 */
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

/** Plain `yield someGen()` (not yield*) surfaces a Generator object during probe. */
const isGenerator = (value: unknown): value is Generator<unknown, unknown, unknown> =>
  typeof value === "object"
  && value !== null
  && typeof (value as Generator).next === "function"
  && typeof (value as Generator).throw === "function"
  && typeof (value as Generator).return === "function"

export interface Plugin<A, E = never, R = never> {
  requirements: ReadonlyArray<PluginService<any>>
  effect: Effect.Effect<A, E, R>
}

export const gen = <Eff extends Effect.Effect<any, any, any>, AEff>(
  fn: () => Generator<Eff, AEff, never>
): Plugin<AEff, Effect.Error<Eff>, Effect.Services<Eff>> => {
  const seen = new Set<PluginService<any>>()
  const requirements: Array<PluginService<any>> = []

  const it = fn()
  let step = it.next()

  while (!step.done) {
    const yielded = step.value
    if (isPluginService(yielded)) {
      if (!seen.has(yielded)) {
        seen.add(yielded)
        requirements.push(yielded)
      }
      // Feed a stub so the generator can continue without real services.
      step = it.next(stubFor() as never)
      continue
    }
    // Ordinary Effects / nested Generators are for the real run — do not dry-run them.
    // Note: `yield* innerGen()` is already flattened by the iterator protocol; branded
    // services inside still hit isPluginService above. This branch is for `yield gen()`.
    if (Effect.isEffect(yielded) || isGenerator(yielded)) {
      step = it.next(stubFor() as never)
      continue
    }
    throw new InvalidPluginProbeYield({
      description: `Plugin.gen probe: yielded a value that is not a Plugin.service, Effect, or Generator. `
        + `yield* Plugin.service(...) is collected; Effects and Generators are skipped. `
        + `Got: ${describe(yielded)}`
    })
  }

  return {
    requirements,
    effect: Effect.gen(fn) as Effect.Effect<AEff, Effect.Error<Eff>, Effect.Services<Eff>>
  }
}
