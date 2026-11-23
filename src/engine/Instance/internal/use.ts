import { Effect } from "effect"
import * as EngineContext from "../../EngineContext.ts"
import type { PluginGraph, PluginNode } from "../../Plugin/internal/graph.ts"
import * as Registry from "../../Registry/internal/core.ts"
import { createInstance } from "./lifecycle.ts"
import { supervise } from "./supervise.ts"

export interface UseOptions {
  readonly name?: string | undefined
  /** Isolate map for this mount; omitted → empty map (all DefaultRealm). */
  readonly context?: EngineContext.EngineContext | undefined
}

const nodeName = (node: PluginNode<any, any, any>, index: number): string => {
  if (node.provides.length > 0) {
    return node.provides.map((tag) => tag.pluginKey).join("+")
  }
  return `anonymous#${index}`
}

/**
 * Install a PluginGraph: one child Instance per node, each supervised in a fork.
 * Returns the root immediately (children may still be Pending).
 */
export const use = Effect.fnUntraced(function*(
  graph: PluginGraph<any, any, any>,
  options?: UseOptions
) {
  const registry = yield* Registry.Registry
  const root = yield* createInstance({
    name: options?.name ?? "app"
  })
  const ctx = options?.context ?? EngineContext.make()

  for (let index = 0; index < graph.nodes.length; index++) {
    const node = graph.nodes[index]!
    const child = yield* createInstance({
      name: nodeName(node, index),
      parent: root
    })

    yield* Effect.forkChild(supervise(registry, child, node, ctx))
  }

  return root
})
