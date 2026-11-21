import { Effect } from "effect"
import type { Registry } from "../../.."
import type { PluginNode } from "../../Plugin"

export const mountNode = (
  registry: Registry.Registry,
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
