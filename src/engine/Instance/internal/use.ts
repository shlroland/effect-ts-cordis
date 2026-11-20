import { Effect, Exit } from "effect"
import type { PluginGraph, PluginNode } from "../../Plugin/internal/graph.ts"
import { type Registry, RegistryTag } from "../../registry.ts"
import { createInstance } from "./lifecycle.ts"

export interface UseOptions {
  readonly name?: string | undefined
}

const mountNode = (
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

/**
 * Cold-path mount of a PluginGraph into a Registry.
 *
 * Assumes requirements are already in the Registry or satisfied by earlier
 * nodes in `graph.nodes` (Plugin.provide order). No Pending-wait / notify yet.
 */
export const use = Effect.fnUntraced(function*(
  graph: PluginGraph<any, any, any, any>,
  options?: UseOptions
) {
  const registry = yield* RegistryTag
  const instance = yield* createInstance({
    name: options?.name ?? "app"
  })

  yield* instance.transition("Loading")

  const exit = yield* Effect.exit(
    Effect.forEach(graph.nodes, (node) => mountNode(registry, node), {
      concurrency: 1
    })
  )

  if (Exit.isFailure(exit)) {
    yield* instance.transition("Failed")
    return yield* Effect.failCause(exit.cause)
  }

  yield* instance.transition("Active")
  return instance
})
