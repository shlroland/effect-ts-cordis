import { Effect, Exit } from "effect"
import type { PluginGraph, PluginNode } from "../../Plugin/internal/graph.ts"
import { type Registry, RegistryTag } from "../../Registry/internal/core.ts"
import { createInstance } from "./lifecycle.ts"

export interface UseOptions {
  readonly name?: string | undefined
}

const nodeName = (node: PluginNode<any, any, any>, index: number): string => {
  if (node.provides.length > 0) {
    return node.provides.map((tag) => tag.pluginKey).join("+")
  }
  return `anonymous#${index}`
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
 * One child Instance per node (Scope-forked from the root). Assumes requirements
 * are already in the Registry or satisfied by earlier nodes. No Pending-wait yet.
 */
export const use = Effect.fnUntraced(function*(
  graph: PluginGraph<any, any, any>,
  options?: UseOptions
) {
  const registry = yield* RegistryTag
  const root = yield* createInstance({
    name: options?.name ?? "app"
  })

  yield* root.transition("Loading")

  const exit = yield* Effect.exit(
    Effect.forEach(
      graph.nodes,
      (node, index) =>
        Effect.gen(function*() {
          const child = yield* createInstance({
            name: nodeName(node, index),
            parent: root
          })
          yield* child.transition("Loading")
          const nodeExit = yield* Effect.exit(mountNode(registry, node))
          if (Exit.isFailure(nodeExit)) {
            yield* child.transition("Failed")
            return yield* Effect.failCause(nodeExit.cause)
          }
          yield* child.transition("Active")
        }),
      { concurrency: 1 }
    )
  )

  if (Exit.isFailure(exit)) {
    yield* root.transition("Failed")
    return yield* Effect.failCause(exit.cause)
  }

  yield* root.transition("Active")
  return root
})
