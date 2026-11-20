import { Context, Effect } from "effect"
import { dual } from "effect/Function"
import {
  describe,
  DuplicateProvide,
  InvalidPluginProbeYield,
  isGenerator,
  isPluginService,
  makeGraph,
  type PluginGraph,
  type PluginNode,
  type PluginService,
  PluginServiceBrand,
  stubFor
} from "./kit.ts"

/** Brand a Context.Service so Plugin.gen can recognize `yield* Database`. */
export const service = <Shape>(key: string): PluginService<Shape> => {
  const tag = Context.Service<Shape>(key)
  return Object.assign(tag, {
    [PluginServiceBrand]: true as const,
    pluginKey: key
  })
}

export const gen = <Eff extends Effect.Effect<any, any, any>, AEff>(
  fn: () => Generator<Eff, AEff, never>
): PluginGraph<AEff, Effect.Error<Eff>, Effect.Services<Eff>> => {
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
      step = it.next(stubFor() as never)
      continue
    }
    // Ordinary Effects / nested Generators are for the real run — do not dry-run them.
    // `yield* innerGen()` is flattened; this branch is for `yield gen()`.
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

  const pluginNode: PluginNode<AEff, Effect.Error<Eff>, Effect.Services<Eff>> = {
    requirements,
    provides: [],
    effect: Effect.gen(fn) as Effect.Effect<AEff, Effect.Error<Eff>, Effect.Services<Eff>>
  }

  return makeGraph([pluginNode])
}

/**
 * Layer-like node: probe `requirements` from `fn`, declare `provides: [tag]`.
 * Success value of `fn` should be the implementation for `tag` (`AEff extends Shape`).
 * Yielding `tag` itself is dropped from requirements to avoid a self-wait cycle.
 */
export const effect = <Shape, Eff extends Effect.Effect<any, any, any>, AEff extends Shape>(
  tag: PluginService<Shape>,
  fn: () => Generator<Eff, AEff, never>
): PluginGraph<AEff, Effect.Error<Eff>, Effect.Services<Eff>> => {
  const graph = gen(fn)
  const node = graph.nodes[0]!
  return makeGraph([{
    requirements: node.requirements.filter((s) => s !== tag),
    provides: [tag],
    effect: node.effect
  }])
}

/**
 * Flatten node groups in order.
 * - Same node reference → skip (idempotent merge/provide)
 * - Different nodes with the same provides.pluginKey → DuplicateProvide
 */
const concatNodes = (
  groups: ReadonlyArray<ReadonlyArray<PluginNode<any, any, any>>>
): Array<PluginNode<any, any, any>> => {
  const out: Array<PluginNode<any, any, any>> = []
  const seenRef = new Set<PluginNode<any, any, any>>()
  const keyOwner = new Map<string, PluginNode<any, any, any>>()

  for (const group of groups) {
    for (const node of group) {
      if (seenRef.has(node)) {
        continue
      }
      for (const provided of node.provides) {
        const owner = keyOwner.get(provided.pluginKey)
        if (owner !== undefined && owner !== node) {
          throw new DuplicateProvide({ pluginKey: provided.pluginKey })
        }
      }
      seenRef.add(node)
      for (const provided of node.provides) {
        keyOwner.set(provided.pluginKey, node)
      }
      out.push(node)
    }
  }
  return out
}

export const mergeAll = <const Graphs extends ReadonlyArray<PluginGraph<any, any, any>>>(
  ...graphs: Graphs
): PluginGraph<
  Graphs[number] extends PluginGraph<infer A, any, any> ? A : never,
  Graphs[number] extends PluginGraph<any, infer E, any> ? E : never,
  Graphs[number] extends PluginGraph<any, any, infer R> ? R : never
> => makeGraph(concatNodes(graphs.map((graph) => graph.nodes)) as any)

export const merge: {
  <A2, E2, R2>(
    that: PluginGraph<A2, E2, R2>
  ): <A, E, R>(self: PluginGraph<A, E, R>) => PluginGraph<A | A2, E | E2, R | R2>
  <A, E, R, A2, E2, R2>(
    self: PluginGraph<A, E, R>,
    that: PluginGraph<A2, E2, R2>
  ): PluginGraph<A | A2, E | E2, R | R2>
} = dual(2, (self: PluginGraph<any, any, any>, that: PluginGraph<any, any, any>) => mergeAll(self, that))

/**
 * Feed `dependency` into `self` (Layer.provide style).
 * Graph nodes stay separate: dependency nodes first, then self — no fused effect.
 *
 * Type aligns with `Layer.provide`:
 *   Layer<ROut2, E|E2, RIn | Exclude<RIn2, ROut>>
 * → PluginGraph<A, E|E2, R2 | Exclude<R, A2>>
 * i.e. keep self's success `A`, union errors, reduce self's `R` by dependency's `A`.
 *
 * ```ts
 * BotLive.pipe(Plugin.provide(DatabaseLive), Plugin.provide(LoggerLive))
 * Plugin.provide(BotLive, DatabaseLive)
 * ```
 */
export const provide: {
  <A2, E2, R2>(
    dependency: PluginGraph<A2, E2, R2>
  ): <A, E, R>(
    self: PluginGraph<A, E, R>
  ) => PluginGraph<A, E | E2, R2 | Exclude<R, A2>>
  <A, E, R, A2, E2, R2>(
    self: PluginGraph<A, E, R>,
    dependency: PluginGraph<A2, E2, R2>
  ): PluginGraph<A, E | E2, R2 | Exclude<R, A2>>
} = dual(
  2,
  (self: PluginGraph<any, any, any>, dependency: PluginGraph<any, any, any>) =>
    makeGraph(concatNodes([dependency.nodes, self.nodes]) as any)
)

/** Author-facing API object (Layer-like). */
export const Plugin = {
  service,
  gen,
  effect,
  merge,
  mergeAll,
  provide
} as const
