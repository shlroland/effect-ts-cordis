import { Effect, Exit, Stream } from "effect"
import type { Registry } from "../../.."
import type { PluginNode } from "../../Plugin"
import type { Instance } from "./lifecycle"
import { mountNode } from "./mountNode"

const allPresent = (registry: Registry.Registry, requirements: PluginNode<any, any, any>["requirements"]) =>
  Effect.gen(function*() {
    for (const tag of requirements) {
      const provided = yield* Effect.exit(registry.get(tag))
      if (Exit.isFailure(provided)) {
        return false
      }
    }
    return true
  })

export const supervise = (
  registry: Registry.Registry,
  child: Instance,
  node: PluginNode<any, any, any>
) =>
  Effect.gen(function*() {
    yield* registry.changes.pipe(
      Stream.mapEffect(() => allPresent(registry, node.requirements)),
      Stream.filter((o) => o),
      Stream.take(1),
      Stream.runDrain
    )

    yield* child.transition("Loading")
    const exit = yield* Effect.exit(mountNode(registry, node))
    if (Exit.isFailure(exit)) {
      yield* child.transition("Failed")
      return yield* Effect.failCause(exit.cause)
    }
    yield* child.transition("Active")
    return yield* Effect.void
  })
