import { type Context, type Effect, Schema } from "effect"
import { type Pipeable, Prototype as PipeablePrototype } from "effect/Pipeable"

export const PluginServiceBrand: unique symbol = Symbol.for("effect-ts-cordis/PluginService")

export type PluginService<Shape> = Context.Service<Shape, Shape> & {
  readonly [PluginServiceBrand]: true
  /** Display / Effect Context key. Identity for dedup is the tag reference itself. */
  readonly pluginKey: string
}

/**
 * Effect `R` identifiers covered by an explicit `requires` list.
 * Cover: `[Effect.Services<Eff>] extends [IdentifiersOf<Requires>]` (`R ⊆ Ids`).
 * Empty `requires` → `never` (not `unknown` — bare `[number]` on `[]` is unsafe).
 */
export type IdentifiersOf<Req extends ReadonlyArray<Context.Key<any, any>>> = [Req[number]] extends [never] ? never
  : Req[number] extends Context.Key<infer I, any> ? I
  : never

/** Compile-time signal when body `R` is not covered by `requires`. */
export type CoverMismatch<Listed, R> = {
  readonly _tag: "CoverMismatch"
  /** Services the body needs */
  readonly R: R
  /** Identifiers listed in `requires` */
  readonly listed: Listed
}

/**
 * Generator factory accepted by `gen` / `effect` only when `R ⊆ IdentifiersOf<Requires>`.
 */
export type CoverFn<
  Requires extends ReadonlyArray<Context.Key<any, any>>,
  Eff extends Effect.Effect<any, any, any>,
  AEff
> = [Effect.Services<Eff>] extends [IdentifiersOf<Requires>] ? () => Generator<Eff, AEff, never>
  : CoverMismatch<IdentifiersOf<Requires>, Effect.Services<Eff>>

export const isPluginService = <Shape>(service: unknown): service is PluginService<Shape> =>
  (typeof service === "object" || typeof service === "function")
  && service !== null
  && PluginServiceBrand in service

/** A `requires` entry was not a Plugin.service tag. */
export class InvalidRequirement extends Schema.TaggedError<InvalidRequirement>()("InvalidRequirement", {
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

/**
 * Layer-like plugin node. Named PluginNode so the `Plugin` API object can share
 * the author-facing `Plugin.*` namespace without a type/value export clash.
 */
export interface PluginNode<A, E = never, R = never> {
  readonly requirements: ReadonlyArray<PluginService<any>>
  readonly provides: ReadonlyArray<PluginService<any>>
  readonly effect: Effect.Effect<A, E, R>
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
