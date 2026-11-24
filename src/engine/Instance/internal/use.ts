import { Effect } from "effect"
import * as EngineContext from "../../EngineContext.ts"
import * as Events from "../../Events.ts"
import type { PluginGraph, PluginNode } from "../../Plugin/internal/graph.ts"
import * as Registry from "../../Registry/internal/core.ts"
import { type Instance, make } from "./lifecycle.ts"
import { supervise } from "./supervise.ts"

export interface UseOptions {
  readonly name?: string | undefined
  /** Isolate map for this mount; omitted → empty map (all DefaultRealm). */
  readonly context?: EngineContext.EngineContext | undefined

  readonly events?: Events.Events | undefined

  readonly parent?: Instance | undefined // 类型用 lifecycle 的 Instance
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
  const root = yield* make({
    name: options?.name ?? "app",
    parent: options?.parent
  })
  const ctx = options?.context ?? EngineContext.make()
  const events = options?.events ?? (yield* Events.make())

  for (let index = 0; index < graph.nodes.length; index++) {
    const node = graph.nodes[index]!
    const child = yield* make({
      name: nodeName(node, index),
      parent: root
    })

    // Tie supervise to the Instance scope — not the caller fiber — so
    // `Effect.runPromise(Instance.use)` (ctx.plugin) does not interrupt the loop.
    yield* Effect.forkIn(supervise(registry, child, node, ctx, events), child.scope)
  }

  return root
})
