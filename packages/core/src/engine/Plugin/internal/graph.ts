import { type Effect, Schema, type Types } from "effect"
import { type Pipeable, Prototype as PipeablePrototype } from "effect/Pipeable"
import type { IdentifiersOf, PluginId, PluginService } from "./service.ts"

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
  readonly requirements: ReadonlyArray<PluginService<any, any>>
  readonly provides: ReadonlyArray<PluginService<any, any>>
  readonly effect: Effect.Effect<A, E, R>
}

// The dependency contract is valid only while a copy retains both the original
// body and the original waits. A spread that replaces either must infer it again.
declare const GraphTypes: unique symbol
type GraphNodes<P, E, R, U> =
  & ReadonlyArray<
    PluginNode<any, E, R> & {
      readonly requirements: ReadonlyArray<PluginService<any, any>> & { readonly [GraphTypes]?: U }
      readonly effect: Effect.Effect<any, E, R> & { readonly [GraphTypes]: U }
    }
  >
  & { readonly [GraphTypes]: P }

type Unlisted<Node extends PluginNode<any, any, any>, R> = typeof GraphTypes extends keyof Node["requirements"]
  ? Node["effect"] extends { readonly [GraphTypes]: infer U } ? U : Extract<R, PluginId<any>>
  : Exclude<Extract<R, PluginId<any>>, IdentifiersOf<Node["requirements"]>>

type NodeTypes<Node> = Node extends PluginNode<any, infer E, infer R> ? readonly [E, R, Unlisted<Node, R>]
  : never

type Incompatible<Tag, A> = Tag extends PluginService<any, infer Shape> ? [A] extends [Shape] ? never : Tag : never
type InvalidProviders<Node> = Node extends PluginNode<infer A, any, any> ? Incompatible<Node["provides"][number], A>
  : never

/**
 * Layer-like graph of plugin nodes.
 *
 * - `Provides` — service identities this graph registers into the Registry
 * - `E` — error channel
 * - `R` — residual Effect context (Plugin identities and ambient services)
 * - `Unlisted` — identities read by a body without a corresponding runtime wait
 */
export interface PluginGraph<
  out Provides = unknown,
  out E = never,
  out R = never,
  out Unlisted = Extract<R, PluginId<any>>
> extends Pipeable {
  readonly nodes: GraphNodes<Provides, E, R, Unlisted>
  readonly _Provides: Types.Covariant<Provides>
  readonly _E: Types.Covariant<E>
  readonly _R: Types.Covariant<R>
  readonly _Unlisted: Types.Covariant<Unlisted>
}

export function makeGraph<const Nodes extends ReadonlyArray<PluginNode<any, any, any>>>(
  nodes: Nodes & ([InvalidProviders<NoInfer<Nodes[number]>>] extends [never] ? unknown : never)
): PluginGraph<
  Nodes extends { readonly [GraphTypes]: infer Provides } ? Provides : never,
  NodeTypes<Nodes[number]>[0],
  NodeTypes<Nodes[number]>[1],
  NodeTypes<Nodes[number]>[2]
>
export function makeGraph(nodes: ReadonlyArray<PluginNode<any, any, any>>): PluginGraph<any, any, any, any> {
  return assembleGraph(nodes)
}

/** Internal builders already validate their effect result against the service tag. */
export function assembleGraph<Provides = never, E = never, R = never, Unlisted = Extract<R, PluginId<any>>>(
  nodes: ReadonlyArray<PluginNode<any, E, R>>
): PluginGraph<Provides, E, R, Unlisted> {
  return Object.assign(Object.create(PipeablePrototype), {
    nodes,
    _Provides: (_: never) => _,
    _E: (_: never) => _,
    _R: (_: never) => _,
    _Unlisted: (_: never) => _
  }) as PluginGraph<any, any, any, any>
}

const nodeLabel = (node: PluginNode<any, any, any>, index: number): string => {
  if (node.provides.length > 0) {
    return node.provides.map((tag) => tag.pluginKey).join("+")
  }
  return `anonymous#${index}`
}

const providesRequirement = (
  node: PluginNode<any, any, any>,
  requirement: PluginService<any, any>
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
export const concatNodes = (
  groups: ReadonlyArray<ReadonlyArray<PluginNode<any, any, any>>>
): Array<PluginNode<any, any, any>> => {
  const out: Array<PluginNode<any, any, any>> = []
  const seenNodes = new Set<PluginNode<any, any, any>>()
  const tagOwner = new Map<PluginService<any, any>, PluginNode<any, any, any>>()
  const keyOwner = new Map<string, PluginService<any, any>>()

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
