import { Context, Effect } from "effect"
import { dual } from "effect/Function"
import {
  CircularDependency,
  type CoverFn,
  DuplicateProvide,
  InvalidRequirement,
  isPluginService,
  makeGraph,
  type PluginGraph,
  type PluginNode,
  type PluginService,
  PluginServiceBrand
} from "./kit.ts"

/** Brand a Context.Service for Plugin graph identity (requires / provides / dedup). */
export const service = <Shape>(key: string): PluginService<Shape> => {
  const tag = Context.Service<Shape>(key)
  return Object.assign(tag, {
    [PluginServiceBrand]: true as const,
    pluginKey: key
  })
}

const normalizeRequires = (
  requires: ReadonlyArray<PluginService<any>>,
  exclude?: PluginService<any>
): Array<PluginService<any>> => {
  const out: Array<PluginService<any>> = []
  const seen = new Set<PluginService<any>>()
  for (const tag of requires) {
    if (!isPluginService(tag)) {
      throw new InvalidRequirement({
        description: `Plugin requires entries must be Plugin.service tags. Got: ${String(tag)}`
      })
    }
    if (exclude !== undefined && tag === exclude) {
      continue
    }
    if (seen.has(tag)) {
      continue
    }
    seen.add(tag)
    out.push(tag)
  }
  return out
}

/**
 * Build a single-node graph with explicit hot-load requirements.
 * Cover: body `R ⊆ IdentifiersOf(requires)` (see `CoverFn`). Ambient-free APIs (e.g. log) are fine;
 * services that widen `R` (e.g. Scope) must be listed or provided by the host.
 */
export const gen = <
  const Requires extends ReadonlyArray<PluginService<any>>,
  Eff extends Effect.Effect<any, any, any>,
  AEff
>(
  requires: Requires,
  fn: CoverFn<Requires, Eff, AEff>
): PluginGraph<AEff, Effect.Error<Eff>, Effect.Services<Eff>> => {
  const pluginNode: PluginNode<AEff, Effect.Error<Eff>, Effect.Services<Eff>> = {
    requirements: normalizeRequires(requires),
    provides: [],
    effect: Effect.gen(fn as () => Generator<Eff, AEff, never>) as Effect.Effect<
      AEff,
      Effect.Error<Eff>,
      Effect.Services<Eff>
    >
  }
  return makeGraph([pluginNode])
}

/**
 * Layer-like node: explicit `requires`, `provides: [tag]`.
 * Cover: body `R ⊆ IdentifiersOf(requires)`. Listing `tag` itself is ignored at runtime (no self-wait).
 * Success value of `fn` should be the implementation for `tag` (`AEff extends Shape`).
 */
export const effect = <
  Shape,
  const Requires extends ReadonlyArray<PluginService<any>>,
  Eff extends Effect.Effect<any, any, any>,
  AEff extends Shape
>(
  tag: PluginService<Shape>,
  requires: Requires,
  fn: CoverFn<Requires, Eff, AEff>
): PluginGraph<AEff, Effect.Error<Eff>, Effect.Services<Eff>> => {
  const pluginNode: PluginNode<AEff, Effect.Error<Eff>, Effect.Services<Eff>> = {
    requirements: normalizeRequires(requires, tag),
    provides: [tag],
    effect: Effect.gen(fn as () => Generator<Eff, AEff, never>) as Effect.Effect<
      AEff,
      Effect.Error<Eff>,
      Effect.Services<Eff>
    >
  }
  return makeGraph([pluginNode])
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
 * → PluginGraph<A, E|E2, R2 | Exclude<R, A2>>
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
