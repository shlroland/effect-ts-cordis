import { Effect } from "effect"
import type { PluginNode } from "../../Plugin/internal/graph.ts"
import type { Registry } from "../../Registry/internal/core.ts"

export const mountNode = (
  registry: Registry,
  node: PluginNode<any, any, any>
): Effect.Effect<void, unknown> => {
  const program = Effect.gen(function*() {
    let runnable: Effect.Effect<unknown, unknown, any> = node.effect
    for (const tag of node.requirements) {
      const live = yield* registry.get(tag)
      runnable = Effect.provideService(runnable, tag, live)
    }
    const value = yield* runnable
    for (const tag of node.provides) {
      yield* registry.provide(tag, value)
    }
  })
  return program as Effect.Effect<void, unknown>
}

/** Drop this node's provides from the Registry (Step 2 unload). */
export const unmountNode = (
  registry: Registry,
  node: PluginNode<any, any, any>
): Effect.Effect<void> =>
  Effect.gen(function*() {
    for (const tag of node.provides) {
      yield* registry.unregister(tag)
    }
  })
