import { Context, Effect } from "effect"
import { dual } from "effect/Function"
import { concatNodes, makeGraph, type PluginGraph, type PluginNode } from "./graph.ts"
import {
  type CoverFn,
  type Dependencies,
  InvalidRequirement,
  isDependencies,
  normalizeRequires,
  type PluginService,
  PluginServiceBrand,
  type RequiresInput,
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

const buildGen = <A, E, R>(
  requires: ReadonlyArray<PluginService<any>>,
  effect: Effect.Effect<A, E, R>
): PluginGraph<never, E, R> => {
  const pluginNode: PluginNode<A, E, R> = {
    requirements: normalizeRequires(requires),
    provides: [],
    effect
  }
  return makeGraph([pluginNode])
}

const buildEffect = <Shape, E, R>(
  tag: PluginService<Shape>,
  requires: ReadonlyArray<PluginService<any>>,
  effect: Effect.Effect<Shape, E, R>
): PluginGraph<Shape, E, R> => {
  const pluginNode: PluginNode<Shape, E, R> = {
    requirements: normalizeRequires(requires, [tag]),
    provides: [tag],
    effect
  }
  return makeGraph([pluginNode])
}

type GeneratorSetup = (inject?: Dependencies) => Generator<Effect.Effect<any, any, any>, any, never>

type GeneratorArgs =
  | [setup: GeneratorSetup]
  | [requires: ReadonlyArray<PluginService<any>> | Dependencies, setup: GeneratorSetup]

const prepareGenerator = (args: GeneratorArgs) => {
  if (args.length === 1) {
    return { requirements: [], body: Effect.gen(args[0]) }
  }
  const [requires, setup] = args
  return {
    requirements: tagsFromInput(requires),
    body: Effect.gen(isDependencies(requires) ? () => setup(requires) : setup)
  }
}

/**
 * Build a single-node graph with `Provides = never` (anonymous).
 *
 * - `gen(fn)` — deferred: value-level requires via `Plugin.requires` later.
 * - `gen(requires, fn)` — immediate cover `R ⊆ IdentifiersOf(requires)`.
 * Graph `R` is always the body's Effect services (Listed merged into R).
 */
export const gen: {
  <Eff extends Effect.Effect<any, any, any>, AEff>(
    fn: () => Generator<Eff, AEff, never>
  ): PluginGraph<never, Effect.Error<Eff>, Effect.Services<Eff>>
  <const Requires extends ReadonlyArray<PluginService<any>>, Eff extends Effect.Effect<any, any, any>, AEff>(
    requires: Requires,
    fn: CoverFn<Requires, Eff, AEff>
  ): PluginGraph<never, Effect.Error<Eff>, Effect.Services<Eff>>
  <const Inject extends Dependencies, Eff extends Effect.Effect<any, any, any>, AEff>(
    inject: Inject,
    fn: (inject: Inject) => Generator<Eff, AEff, never>
  ): PluginGraph<never, Effect.Error<Eff>, Effect.Services<Eff>>
} = ((
  ...args: GeneratorArgs
): PluginGraph<never, any, any> => {
  const { requirements, body } = prepareGenerator(args)
  return buildGen(requirements, body)
}) as typeof gen

/**
 * Layer-like node with `Provides = Shape`.
 *
 * - `effect(tag, fn)` — deferred value-level requirements.
 * - `effect(tag, requires, fn)` — immediate cover.
 * Listing `tag` itself in requires is ignored at runtime (no self-wait).
 */
export const effect: {
  <Shape, Eff extends Effect.Effect<any, any, any>, AEff extends Shape>(
    tag: PluginService<Shape>,
    fn: () => Generator<Eff, AEff, never>
  ): PluginGraph<Shape, Effect.Error<Eff>, Effect.Services<Eff>>
  <
    Shape,
    const Requires extends ReadonlyArray<PluginService<any>>,
    Eff extends Effect.Effect<any, any, any>,
    AEff extends Shape
  >(
    tag: PluginService<Shape>,
    requires: Requires,
    fn: CoverFn<Requires, Eff, AEff>
  ): PluginGraph<Shape, Effect.Error<Eff>, Effect.Services<Eff>>
  <Shape, const Inject extends Dependencies, Eff extends Effect.Effect<any, any, any>, AEff extends Shape>(
    tag: PluginService<Shape>,
    inject: Inject,
    fn: (inject: Inject) => Generator<Eff, AEff, never>
  ): PluginGraph<Shape, Effect.Error<Eff>, Effect.Services<Eff>>
} = ((
  tag: PluginService<any>,
  ...args: GeneratorArgs
): PluginGraph<any, any, any> => {
  const { requirements, body } = prepareGenerator(args)
  return buildEffect(tag, requirements, body)
}) as typeof effect

const mergeRequiresIntoGraph = <P, E, R>(
  self: PluginGraph<P, E, R>,
  input: RequiresInput
): PluginGraph<P, E, R> => {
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
 * Value-level only — does not change `Provides` / `R` (R already comes from the body).
 */
export const requires: {
  <S>(
    tag: PluginService<S>
  ): <P, E, R>(self: PluginGraph<P, E, R>) => PluginGraph<P, E, R>
  <const Tags extends ReadonlyArray<PluginService<any>> | Dependencies>(
    tags: Tags
  ): <P, E, R>(self: PluginGraph<P, E, R>) => PluginGraph<P, E, R>
  <P, E, R, S>(
    self: PluginGraph<P, E, R>,
    tag: PluginService<S>
  ): PluginGraph<P, E, R>
  <P, E, R, const Tags extends ReadonlyArray<PluginService<any>> | Dependencies>(
    self: PluginGraph<P, E, R>,
    tags: Tags
  ): PluginGraph<P, E, R>
} = dual(
  2,
  (self: PluginGraph<any, any, any>, input: RequiresInput): PluginGraph<any, any, any> =>
    mergeRequiresIntoGraph(self, input)
)

export const mergeAll = <const Graphs extends ReadonlyArray<PluginGraph<any, any, any>>>(
  ...graphs: Graphs
): PluginGraph<
  Graphs[number] extends PluginGraph<infer P, any, any> ? P : never,
  Graphs[number] extends PluginGraph<any, infer E, any> ? E : never,
  Graphs[number] extends PluginGraph<any, any, infer R> ? R : never
> => makeGraph(concatNodes(graphs.map((graph) => graph.nodes)) as any)

export const merge: {
  <P2, E2, R2>(
    that: PluginGraph<P2, E2, R2>
  ): <P, E, R>(self: PluginGraph<P, E, R>) => PluginGraph<P | P2, E | E2, R | R2>
  <P, E, R, P2, E2, R2>(
    self: PluginGraph<P, E, R>,
    that: PluginGraph<P2, E2, R2>
  ): PluginGraph<P | P2, E | E2, R | R2>
} = dual(
  2,
  (self: PluginGraph<any, any, any>, that: PluginGraph<any, any, any>) => mergeAll(self, that)
)

/**
 * Feed `dependency` into `self` (Layer.provide style).
 * Nodes stay separate; Provides union; residual R excludes dependency Provides.
 *
 * → PluginGraph<P | P2, E | E2, R2 | Exclude<R, P2>>
 */
export const provide: {
  <P2, E2, R2>(
    dependency: PluginGraph<P2, E2, R2>
  ): <P, E, R>(
    self: PluginGraph<P, E, R>
  ) => PluginGraph<P | P2, E | E2, R2 | Exclude<R, P2>>
  <P, E, R, P2, E2, R2>(
    self: PluginGraph<P, E, R>,
    dependency: PluginGraph<P2, E2, R2>
  ): PluginGraph<P | P2, E | E2, R2 | Exclude<R, P2>>
} = dual(
  2,
  (self: PluginGraph<any, any, any>, dependency: PluginGraph<any, any, any>) =>
    makeGraph(concatNodes([dependency.nodes, self.nodes]) as any)
)
