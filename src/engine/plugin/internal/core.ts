import { Context, Effect } from "effect"
import { dual } from "effect/Function"
import {
  CircularDependency,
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

const nodeLabel = (node: PluginNode<any, any, any>, index: number): string => {
  if (node.provides.length > 0) {
    return node.provides.map((tag) => tag.pluginKey).join("+")
  }
  return `anonymous#${index}`
}

const providesRequirement = (
  node: PluginNode<any, any, any>,
  requirement: PluginService<any>
): boolean => node.provides.some((tag) => tag === requirement || tag.pluginKey === requirement.pluginKey)

/** Edge: node → provider of one of its requirements (wait-for graph). */
const assertNoCycles = (nodes: ReadonlyArray<PluginNode<any, any, any>>): void => {
  const indexOf = new Map<PluginNode<any, any, any>, number>(
    nodes.map((node, index) => [node, index])
  )
  const adjacency = new Map<PluginNode<any, any, any>, Array<PluginNode<any, any, any>>>()

  for (const node of nodes) {
    const deps: Array<PluginNode<any, any, any>> = []
    for (const requirement of node.requirements) {
      for (const candidate of nodes) {
        if (candidate === node) {
          continue
        }
        if (providesRequirement(candidate, requirement) && !deps.includes(candidate)) {
          deps.push(candidate)
        }
      }
    }
    adjacency.set(node, deps)
  }

  const visiting = new Set<PluginNode<any, any, any>>()
  const visited = new Set<PluginNode<any, any, any>>()
  const stack: Array<PluginNode<any, any, any>> = []

  const visit = (node: PluginNode<any, any, any>): void => {
    if (visited.has(node)) {
      return
    }
    if (visiting.has(node)) {
      const start = stack.indexOf(node)
      const cycle = stack.slice(start).concat(node)
      throw new CircularDependency({
        path: cycle.map((n) => nodeLabel(n, indexOf.get(n)!))
      })
    }
    visiting.add(node)
    stack.push(node)
    for (const dep of adjacency.get(node) ?? []) {
      visit(dep)
    }
    stack.pop()
    visiting.delete(node)
    visited.add(node)
  }

  for (const node of nodes) {
    visit(node)
  }
}

/**
 * Flatten node groups in order.
 * - Same node reference → skip (idempotent merge/provide)
 * - Same PluginService tag on two nodes → DuplicateProvide
 * - Different tags with the same pluginKey → DuplicateProvide (strict)
 * - requirements→providers cycle → CircularDependency
 */
const concatNodes = (
  groups: ReadonlyArray<ReadonlyArray<PluginNode<any, any, any>>>
): Array<PluginNode<any, any, any>> => {
  const out: Array<PluginNode<any, any, any>> = []
  const seenNodes = new Set<PluginNode<any, any, any>>()
  const tagOwner = new Map<PluginService<any>, PluginNode<any, any, any>>()
  const keyOwner = new Map<string, PluginService<any>>()

  for (const group of groups) {
    for (const node of group) {
      if (seenNodes.has(node)) {
        continue
      }
      for (const tag of node.provides) {
        const ownerByTag = tagOwner.get(tag)
        if (ownerByTag !== undefined && ownerByTag !== node) {
          throw new DuplicateProvide({ pluginKey: tag.pluginKey })
        }
        const existingTag = keyOwner.get(tag.pluginKey)
        if (existingTag !== undefined && existingTag !== tag) {
          throw new DuplicateProvide({ pluginKey: tag.pluginKey })
        }
      }
      seenNodes.add(node)
      for (const tag of node.provides) {
        tagOwner.set(tag, node)
        keyOwner.set(tag.pluginKey, tag)
      }
      out.push(node)
    }
  }
  assertNoCycles(out)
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
