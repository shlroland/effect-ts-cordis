import { type Context, type Effect, Schema } from "effect"
import { type Pipeable, Prototype as PipeablePrototype } from "effect/Pipeable"

export const PluginServiceBrand: unique symbol = Symbol.for("effect-ts-cordis/PluginService")

export type PluginService<Shape> = Context.Service<Shape, Shape> & {
  readonly [PluginServiceBrand]: true
  /** Display / Effect Context key. Identity for dedup is the tag reference itself. */
  readonly pluginKey: string
}

export const isPluginService = <Shape>(service: unknown): service is PluginService<Shape> =>
  (typeof service === "object" || typeof service === "function")
  && service !== null
  && PluginServiceBrand in service

export class InvalidPluginProbeYield extends Schema.TaggedError<InvalidPluginProbeYield>()("InvalidPluginProbeYield", {
  description: Schema.String
}) {}

/**
 * Two different nodes provide the same service identity in one graph.
 * Triggered by the same PluginService reference, or by two tags that share a pluginKey.
 */
export class DuplicateProvide extends Schema.TaggedError<DuplicateProvide>()("DuplicateProvide", {
  pluginKey: Schema.String
}) {}

/** Dependency cycle among graph nodes (requirements → providers). */
export class CircularDependency extends Schema.TaggedError<CircularDependency>()("CircularDependency", {
  path: Schema.Array(Schema.String)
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

/**
 * Layer-like graph of plugin nodes.
 * For a single-node graph, `A`/`E`/`R` match that node.
 * After merge/provide, they widen to the union of member nodes (like Layer.mergeAll).
 */
export interface PluginGraph<out A = unknown, out E = never, out R = never> extends Pipeable {
  readonly nodes: ReadonlyArray<PluginNode<A, E, R>>
}

export const makeGraph = <A, E = never, R = never>(
  nodes: ReadonlyArray<PluginNode<A, E, R>>
): PluginGraph<A, E, R> => Object.assign(Object.create(PipeablePrototype), { nodes }) as PluginGraph<A, E, R>
