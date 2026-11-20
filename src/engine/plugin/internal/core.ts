import { Context, Effect } from "effect"
import { dual } from "effect/Function"
import { concatNodes, makeGraph, type PluginGraph, type PluginNode } from "./graph.ts"
import {
  type CoverFn,
  type IdentifiersOf,
  InvalidRequirement,
  normalizeRequires,
  type PluginService,
  PluginServiceBrand,
  tagsFromInput
} from "./service.ts"

/** Brand a Context.Service for Plugin graph identity (requires / provides / dedup). */
export const service = <Shape>(key: string): PluginService<Shape> => {
  const tag = Context.Service<Shape>(key)
  return Object.assign(tag, {
    [PluginServiceBrand]: true as const,
    pluginKey: key
  })
}

const buildGen = <A, E, R, Listed>(
  requires: ReadonlyArray<PluginService<any>>,
  effect: Effect.Effect<A, E, R>
): PluginGraph<A, E, R, Listed> => {
  const pluginNode: PluginNode<A, E, R> = {
    requirements: normalizeRequires(requires),
    provides: [],
    effect
  }
  return makeGraph([pluginNode])
}

const buildEffect = <Shape, E, R, Listed>(
  tag: PluginService<Shape>,
  requires: ReadonlyArray<PluginService<any>>,
  effect: Effect.Effect<Shape, E, R>
): PluginGraph<Shape, E, R, Listed> => {
  const pluginNode: PluginNode<Shape, E, R> = {
    requirements: normalizeRequires(requires, [tag]),
    provides: [tag],
    effect
  }
  return makeGraph([pluginNode])
}

/**
 * Build a single-node graph.
 *
 * - `gen(fn)` — deferred: `Listed = never`; declare deps later with `Plugin.requires`.
 * - `gen(requires, fn)` — immediate: cover `R ⊆ IdentifiersOf(requires)`.
 */
export const gen: {
  <Eff extends Effect.Effect<any, any, any>, AEff>(
    fn: () => Generator<Eff, AEff, never>
  ): PluginGraph<AEff, Effect.Error<Eff>, Effect.Services<Eff>, never>
  <const Requires extends ReadonlyArray<PluginService<any>>, Eff extends Effect.Effect<any, any, any>, AEff>(
    requires: Requires,
    fn: CoverFn<Requires, Eff, AEff>
  ): PluginGraph<AEff, Effect.Error<Eff>, Effect.Services<Eff>, IdentifiersOf<Requires>>
} = ((
  requiresOrFn: ReadonlyArray<PluginService<any>> | (() => Generator<any, any, never>),
  maybeFn?: CoverFn<any, any, any>
): PluginGraph<any, any, any, any> => {
  if (typeof requiresOrFn === "function") {
    return buildGen([], Effect.gen(requiresOrFn))
  }
  return buildGen(
    requiresOrFn,
    Effect.gen(maybeFn as () => Generator<any, any, never>)
  )
}) as typeof gen

/**
 * Layer-like node with `provides: [tag]`.
 *
 * Graph success type is `Shape` (the service identifier), not the inferred return
 * literal — so `provide` can `Exclude<R|Listed, A2>` the same way Layer does.
 *
 * - `effect(tag, fn)` — deferred requirements.
 * - `effect(tag, requires, fn)` — immediate cover.
 * Listing `tag` itself in requires is ignored at runtime (no self-wait).
 */
export const effect: {
  <Shape, Eff extends Effect.Effect<any, any, any>, AEff extends Shape>(
    tag: PluginService<Shape>,
    fn: () => Generator<Eff, AEff, never>
  ): PluginGraph<Shape, Effect.Error<Eff>, Effect.Services<Eff>, never>
  <
    Shape,
    const Requires extends ReadonlyArray<PluginService<any>>,
    Eff extends Effect.Effect<any, any, any>,
    AEff extends Shape
  >(
    tag: PluginService<Shape>,
    requires: Requires,
    fn: CoverFn<Requires, Eff, AEff>
  ): PluginGraph<Shape, Effect.Error<Eff>, Effect.Services<Eff>, IdentifiersOf<Requires>>
} = ((
  tag: PluginService<any>,
  requiresOrFn: ReadonlyArray<PluginService<any>> | (() => Generator<any, any, never>),
  maybeFn?: CoverFn<any, any, any>
): PluginGraph<any, any, any, any> => {
  if (typeof requiresOrFn === "function") {
    return buildEffect(
      tag,
      [],
      Effect.gen(requiresOrFn) as Effect.Effect<any, any, any>
    )
  }
  return buildEffect(
    tag,
    requiresOrFn,
    Effect.gen(maybeFn as () => Generator<any, any, never>) as Effect.Effect<any, any, any>
  )
}) as typeof effect

type RequiresInput = PluginService<any> | ReadonlyArray<PluginService<any>>

const mergeRequiresIntoGraph = (
  self: PluginGraph<any, any, any, any>,
  input: RequiresInput
): PluginGraph<any, any, any, any> => {
  if (self.nodes.length !== 1) {
    throw new InvalidRequirement({
      description: "Plugin.requires only applies to a single-node graph (declare deps before merge/provide)"
    })
  }
  const node = self.nodes[0]!
  const tags = tagsFromInput(input)
  const requirements = normalizeRequires(
    [...node.requirements, ...tags],
    node.provides
  )
  return makeGraph([{ ...node, requirements }])
}

/**
 * Merge hot-load requirements into a single-node graph (dual).
 * Widens `Listed`; does not enforce cover (pay down debt across multiple calls).
 *
 * @example
 * ```ts
 * Plugin.effect(Bot, function*() { ... }).pipe(
 *   Plugin.requires(Database),
 *   Plugin.requires([Logger])
 * )
 * ```
 */
export const requires: {
  <S>(
    tag: PluginService<S>
  ): <A, E, R, L>(self: PluginGraph<A, E, R, L>) => PluginGraph<A, E, R, L | S>
  <const Tags extends ReadonlyArray<PluginService<any>>>(
    tags: Tags
  ): <A, E, R, L>(self: PluginGraph<A, E, R, L>) => PluginGraph<A, E, R, L | IdentifiersOf<Tags>>
  <A, E, R, L, S>(
    self: PluginGraph<A, E, R, L>,
    tag: PluginService<S>
  ): PluginGraph<A, E, R, L | S>
  <A, E, R, L, const Tags extends ReadonlyArray<PluginService<any>>>(
    self: PluginGraph<A, E, R, L>,
    tags: Tags
  ): PluginGraph<A, E, R, L | IdentifiersOf<Tags>>
} = dual(
  2,
  (self: PluginGraph<any, any, any, any>, input: RequiresInput): PluginGraph<any, any, any, any> =>
    mergeRequiresIntoGraph(self, input)
)

export const mergeAll = <const Graphs extends ReadonlyArray<PluginGraph<any, any, any, any>>>(
  ...graphs: Graphs
): PluginGraph<
  Graphs[number] extends PluginGraph<infer A, any, any, any> ? A : never,
  Graphs[number] extends PluginGraph<any, infer E, any, any> ? E : never,
  Graphs[number] extends PluginGraph<any, any, infer R, any> ? R : never,
  Graphs[number] extends PluginGraph<any, any, any, infer L> ? L : never
> => makeGraph(concatNodes(graphs.map((graph) => graph.nodes)) as any)

export const merge: {
  <A2, E2, R2, L2>(
    that: PluginGraph<A2, E2, R2, L2>
  ): <A, E, R, L>(self: PluginGraph<A, E, R, L>) => PluginGraph<A | A2, E | E2, R | R2, L | L2>
  <A, E, R, L, A2, E2, R2, L2>(
    self: PluginGraph<A, E, R, L>,
    that: PluginGraph<A2, E2, R2, L2>
  ): PluginGraph<A | A2, E | E2, R | R2, L | L2>
} = dual(
  2,
  (self: PluginGraph<any, any, any, any>, that: PluginGraph<any, any, any, any>) => mergeAll(self, that)
)

/**
 * Feed `dependency` into `self` (Layer.provide style).
 * Graph nodes stay separate: dependency nodes first, then self — no fused effect.
 *
 * Type aligns with `Layer.provide` for both Effect `R` and declared `Listed`:
 * → PluginGraph<A, E|E2, R2 | Exclude<R, A2>, L2 | Exclude<L, A2>>
 *
 * So after providing every required service implementation, `Listed` (and `R`) become `never`.
 * Value-level `node.requirements` stay for Instance hot-load wiring within the graph.
 */
export const provide: {
  <A2, E2, R2, L2>(
    dependency: PluginGraph<A2, E2, R2, L2>
  ): <A, E, R, L>(
    self: PluginGraph<A, E, R, L>
  ) => PluginGraph<A, E | E2, R2 | Exclude<R, A2>, L2 | Exclude<L, A2>>
  <A, E, R, L, A2, E2, R2, L2>(
    self: PluginGraph<A, E, R, L>,
    dependency: PluginGraph<A2, E2, R2, L2>
  ): PluginGraph<A, E | E2, R2 | Exclude<R, A2>, L2 | Exclude<L, A2>>
} = dual(
  2,
  (self: PluginGraph<any, any, any, any>, dependency: PluginGraph<any, any, any, any>) =>
    makeGraph(concatNodes([dependency.nodes, self.nodes]) as any)
)

/** Author-facing API object (Layer-like). */
export const Plugin = {
  service,
  gen,
  effect,
  requires,
  merge,
  mergeAll,
  provide
} as const
