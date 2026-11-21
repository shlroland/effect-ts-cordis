import { Effect, Exit, Stream } from "effect"
import type { PluginNode } from "../../Plugin/internal/graph.ts"
import type { Registry } from "../../Registry/internal/core.ts"
import type { Instance } from "./lifecycle.ts"
import { mountNode, unmountNode } from "./mountNode.ts"

const allPresent = (
  registry: Registry,
  requirements: PluginNode<any, any, any>["requirements"]
) =>
  Effect.gen(function*() {
    for (const tag of requirements) {
      const provided = yield* Effect.exit(registry.get(tag))
      if (Exit.isFailure(provided)) {
        return false
      }
    }
    return true
  })

const waitUntilPresent = (
  registry: Registry,
  requirements: PluginNode<any, any, any>["requirements"],
  present: boolean
) =>
  registry.changes.pipe(
    Stream.mapEffect(() => allPresent(registry, requirements)),
    Stream.filter((ok) => ok === present),
    Stream.take(1),
    Stream.runDrain
  )

/**
 * Per-node lifecycle loop:
 * Pending → (deps ready) → Loading → Active → (deps lost) → Unloading → Pending → …
 *
 * Nodes with no requirements stay Active until the supervise fiber is interrupted.
 */
export const supervise = (
  registry: Registry,
  child: Instance,
  node: PluginNode<any, any, any>
) =>
  Effect.gen(function*() {
    while (true) {
      yield* waitUntilPresent(registry, node.requirements, true)

      yield* child.transition("Loading")
      const exit = yield* Effect.exit(mountNode(registry, node))
      if (Exit.isFailure(exit)) {
        yield* child.transition("Failed")
        return yield* Effect.failCause(exit.cause)
      }
      yield* child.transition("Active")

      yield* waitUntilPresent(registry, node.requirements, false)

      yield* child.transition("Unloading")
      const unmountExit = yield* Effect.exit(unmountNode(registry, node))
      if (Exit.isFailure(unmountExit)) {
        yield* child.transition("Failed")
        return yield* Effect.failCause(unmountExit.cause)
      }
      yield* child.transition("Pending")
    }
  })
