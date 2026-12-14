import { Context, Effect } from "effect"
import { dual } from "effect/Function"
import { assembleGraph, concatNodes, type PluginGraph, type PluginNode } from "./graph.ts"
import {
  type CoverFn,
  type Dependencies,
  type IdentifiersOf,
  type IdentifiersOfInput,
  InvalidRequirement,
  isDependencies,
  normalizeRequires,
  type PluginId,
  type PluginService,
  PluginServiceBrand,
  type RequiresInput,
  tagsFromInput
} from "./service.ts"

/** Brand a Context.Service for Plugin graph identity (requires / provides / dedup). */
export const service = <const Key extends string>(key: Key) => <Shape = unknown>(): PluginService<Key, Shape> => {
  const tag = Context.Service<PluginId<Key>, Shape>(key)
  return Object.assign(tag, {
    [PluginServiceBrand]: true as const,
    pluginKey: key
  })
}

const buildGen = <A, E, R>(
  requires: ReadonlyArray<PluginService<any, any>>,
  effect: Effect.Effect<A, E, R>
): PluginGraph<never, E, R> => {
  const pluginNode: PluginNode<A, E, R> = {
    requirements: normalizeRequires(requires),
    provides: [],
    effect
  }
  return assembleGraph([pluginNode])
}

const buildEffect = <Key extends string, Shape, E, R>(
  tag: PluginService<Key, Shape>,
  requires: ReadonlyArray<PluginService<any, any>>,
  effect: Effect.Effect<Shape, E, R>
): PluginGraph<PluginId<Key>, E, R> => {
  const pluginNode: PluginNode<Shape, E, R> = {
    requirements: normalizeRequires(requires, [tag]),
    provides: [tag],
    effect
  }
  return assembleGraph([pluginNode])
}

type GeneratorSetup = (inject?: Dependencies) => Generator<Effect.Effect<any, any, any>, any, never>
type Unlisted<Eff, Listed = never> = Exclude<Extract<Effect.Services<Eff>, PluginId<any>>, Listed>

type GeneratorArgs =
  | [setup: GeneratorSetup]
  | [requires: ReadonlyArray<PluginService<any, any>> | Dependencies, setup: GeneratorSetup]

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
 */
export const gen: {
  <Eff extends Effect.Effect<any, any, any>, AEff>(
    fn: () => Generator<Eff, AEff, never>
  ): PluginGraph<never, Effect.Error<Eff>, Effect.Services<Eff>, Unlisted<Eff>>
  <const Requires extends ReadonlyArray<PluginService<any, any>>, Eff extends Effect.Effect<any, any, any>, AEff>(
    requires: Requires,
    fn: CoverFn<Requires, Eff, AEff>
  ): PluginGraph<never, Effect.Error<Eff>, Effect.Services<Eff>, Unlisted<Eff, IdentifiersOf<Requires>>>
  <const Inject extends Dependencies, Eff extends Effect.Effect<any, any, any>, AEff>(
    inject: Inject,
    fn: (inject: Inject) => Generator<Eff, AEff, never>
  ): PluginGraph<never, Effect.Error<Eff>, Effect.Services<Eff>, Unlisted<Eff, IdentifiersOfInput<Inject>>>
} = ((
  ...args: GeneratorArgs
): PluginGraph<never, any, any, any> => {
  const { requirements, body } = prepareGenerator(args)
  return buildGen(requirements, body)
}) as typeof gen

/**
 * Layer-like node that provides the identity of its service.
 * The tag determines the expected implementation, so setup can return a plain object.
 *
 * - `effect(tag, fn)` — deferred value-level requirements.
 * - `effect(tag, requires, fn)` — immediate cover.
 * Listing `tag` itself in requires is ignored at runtime (no self-wait).
 */
export const effect: {
  <Key extends string, Shape, Eff extends Effect.Effect<any, any, any>>(
    tag: PluginService<Key, Shape>,
    fn: () => Generator<Eff, NoInfer<Shape>, never>
  ): PluginGraph<PluginId<Key>, Effect.Error<Eff>, Effect.Services<Eff>, Unlisted<Eff>>
  <
    Key extends string,
    Shape,
    const Requires extends ReadonlyArray<PluginService<any, any>>,
    Eff extends Effect.Effect<any, any, any>
  >(
    tag: PluginService<Key, Shape>,
    requires: Requires,
    fn: CoverFn<Requires, Eff, NoInfer<Shape>>
  ): PluginGraph<
    PluginId<Key>,
    Effect.Error<Eff>,
    Effect.Services<Eff>,
    Unlisted<Eff, Exclude<IdentifiersOf<Requires>, PluginId<Key>>>
  >
  <
    Key extends string,
    Shape,
    const Inject extends Dependencies,
    Eff extends Effect.Effect<any, any, any>
  >(
    tag: PluginService<Key, Shape>,
    inject: Inject,
    fn: (inject: Inject) => Generator<Eff, NoInfer<Shape>, never>
  ): PluginGraph<
    PluginId<Key>,
    Effect.Error<Eff>,
    Effect.Services<Eff>,
    Unlisted<Eff, Exclude<IdentifiersOfInput<Inject>, PluginId<Key>>>
  >
} = ((
  tag: PluginService<any, any>,
  ...args: GeneratorArgs
): PluginGraph<any, any, any, any> => {
  const { requirements, body } = prepareGenerator(args)
  return buildEffect(tag, requirements, body)
}) as typeof effect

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
  return assembleGraph([{ ...node, requirements }])
}

/**
 * Adds runtime waits to a single node without changing its Effect requirements.
 */
export const requires: {
  <const Tags extends RequiresInput>(
    tags: Tags
  ): <P, E, R, U>(
    self: PluginGraph<P, E, R, U>
  ) => PluginGraph<P, E, R, Exclude<U, Exclude<IdentifiersOfInput<Tags>, P>>>
  <P, E, R, U, const Tags extends RequiresInput>(
    self: PluginGraph<P, E, R, U>,
    tags: Tags
  ): PluginGraph<P, E, R, Exclude<U, Exclude<IdentifiersOfInput<Tags>, P>>>
} = dual(2, mergeRequiresIntoGraph)

type Combined<Graph> = Graph extends PluginGraph<infer P, infer E, infer R, infer U>
  ? { readonly provides: P; readonly error: E; readonly requires: R; readonly unlisted: U }
  : never

export const mergeAll = <const Graphs extends ReadonlyArray<PluginGraph<any, any, any, any>>>(
  ...graphs: Graphs
): PluginGraph<
  Combined<Graphs[number]>["provides"],
  Combined<Graphs[number]>["error"],
  Combined<Graphs[number]>["requires"],
  Combined<Graphs[number]>["unlisted"]
> => assembleGraph(concatNodes(graphs.map((graph) => graph.nodes)))

export const merge: {
  <P2, E2, R2, U2>(
    that: PluginGraph<P2, E2, R2, U2>
  ): <P, E, R, U>(self: PluginGraph<P, E, R, U>) => PluginGraph<P | P2, E | E2, R | R2, U | U2>
  <P, E, R, U, P2, E2, R2, U2>(
    self: PluginGraph<P, E, R, U>,
    that: PluginGraph<P2, E2, R2, U2>
  ): PluginGraph<P | P2, E | E2, R | R2, U | U2>
} = dual(
  2,
  (self: PluginGraph<any, any, any, any>, that: PluginGraph<any, any, any, any>) => mergeAll(self, that)
)

/**
 * Feeds a dependency graph into a consumer's declared runtime waits.
 */
export const provide: {
  <P2, E2, R2, U2>(
    dependency: PluginGraph<P2, E2, R2, U2>
  ): <P, E, R, U>(
    self: PluginGraph<P, E, R, U>
  ) => PluginGraph<P | P2, E | E2, R2 | Exclude<R, Extract<P2, PluginId<any>>> | U, U | U2>
  <P, E, R, U, P2, E2, R2, U2>(
    self: PluginGraph<P, E, R, U>,
    dependency: PluginGraph<P2, E2, R2, U2>
  ): PluginGraph<P | P2, E | E2, R2 | Exclude<R, Extract<P2, PluginId<any>>> | U, U | U2>
} = dual(
  2,
  (self: PluginGraph<any, any, any, any>, dependency: PluginGraph<any, any, any, any>) =>
    assembleGraph(concatNodes([dependency.nodes, self.nodes]))
)
