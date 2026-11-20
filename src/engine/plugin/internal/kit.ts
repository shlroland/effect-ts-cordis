import { type Context, type Effect, Schema } from "effect"

export const PluginServiceBrand: unique symbol = Symbol.for("effect-ts-cordis/PluginService")

export type PluginService<Shape> = Context.Service<Shape, Shape> & {
  readonly [PluginServiceBrand]: true
  readonly pluginKey: string
}

export const isPluginService = <Shape>(service: unknown): service is PluginService<Shape> =>
  (typeof service === "object" || typeof service === "function")
  && service !== null
  && PluginServiceBrand in service

export class InvalidPluginProbeYield extends Schema.TaggedError<InvalidPluginProbeYield>()("InvalidPluginProbeYield", {
  description: Schema.String
}) {}

/** Plain `yield someGen()` (not yield*) surfaces a Generator object during probe. */
export const isGenerator = (value: unknown): value is Generator<unknown, unknown, unknown> =>
  typeof value === "object"
  && value !== null
  && typeof (value as Generator).next === "function"
  && typeof (value as Generator).throw === "function"
  && typeof (value as Generator).return === "function"

/**
 * Layer-like plugin node. Named PluginNode so the `Plugin` API object can share
 * the author-facing `Plugin.*` namespace without a type/value export clash.
 */
export interface PluginNode<A, E = never, R = never> {
  readonly requirements: ReadonlyArray<PluginService<any>>
  readonly provides: ReadonlyArray<PluginService<any>>
  readonly effect: Effect.Effect<A, E, R>
}

export const stubFor = (): unknown => {
  const stub: unknown = new Proxy(function() {}, {
    get: () => stubFor(),
    apply: () => stubFor()
  })
  return stub
}

export const describe = (value: unknown): string => {
  if (value === null || value === undefined) return String(value)
  if (
    (typeof value === "object" || typeof value === "function") && value !== null
    && "key" in value
  ) {
    return `Service(${String((value as { key: unknown }).key)})`
  }
  return Object.prototype.toString.call(value)
}
