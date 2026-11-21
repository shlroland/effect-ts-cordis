import { Deferred, Effect, Exit, Option, Scope, Stream } from "effect"
import type { PluginNode } from "../../Plugin/internal/graph.ts"
import type { PluginService } from "../../Plugin/internal/service.ts"
import type { Registry } from "../../Registry/internal/core.ts"
import type { Instance } from "./lifecycle.ts"
import { load, unload } from "./load.ts"

type Requirements = PluginNode<any, any, any>["requirements"]

interface Ticket {
  readonly tag: PluginService<any>
  readonly unloaded: Deferred.Deferred<void>
}

/** Pure Registry query — no Instance side effects. */
const missingKeys = (
  registry: Registry,
  requirements: Requirements
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function*() {
    const missing: Array<string> = []
    for (const tag of requirements) {
      const exit = yield* Effect.exit(registry.get(tag))
      const tearingDown = yield* registry.isTearingDown(tag)
      if (Exit.isFailure(exit) || tearingDown) {
        missing.push(tag.pluginKey)
      }
    }
    return missing
  })

/**
 * Wait until requirements are all present (`ready: true`) or any is missing (`ready: false`).
 * Does not touch Instance / waitReason.
 */
const waitUntil = (
  registry: Registry,
  requirements: Requirements,
  ready: boolean
) =>
  registry.changes.pipe(
    Stream.mapEffect(() => missingKeys(registry, requirements)),
    Stream.filter((missing) => ready ? missing.length === 0 : missing.length > 0),
    Stream.take(1),
    Stream.runDrain
  )

const clearWaitReason = (child: Instance) => child.updateWaitReason(Option.none())

/** Pending: watch Registry, update waitReason, until deps are ready. */
const waitReady = (
  registry: Registry,
  child: Instance,
  requirements: Requirements
) =>
  registry.changes.pipe(
    Stream.mapEffect(() => missingKeys(registry, requirements)),
    Stream.tap((missing) =>
      child.updateWaitReason(
        missing.length === 0
          ? Option.none()
          : Option.some(`waiting for service ${missing.join(", ")}`)
      )
    ),
    Stream.filter((missing) => missing.length === 0),
    Stream.take(1),
    Stream.runDrain
  )

const registerDependent = Effect.fnUntraced(
  function*(registry: Registry, child: Instance, node: PluginNode<any, any, any>) {
    const tickets: Array<Ticket> = yield* Effect.forEach(node.requirements, (tag) =>
      Effect.gen(function*() {
        const unloaded = yield* Deferred.make<void>()
        yield* registry.registerDependent(tag, {
          id: child.id,
          unloaded
        })
        return { tag, unloaded }
      }), { concurrency: "unbounded" })
    return tickets
  }
)

const completeDependentTickets = Effect.fnUntraced(
  function*(
    registry: Registry,
    child: Instance,
    tickets: Array<Ticket>
  ) {
    yield* Effect.forEach(
      tickets,
      ({ tag, unloaded }) =>
        Effect.gen(function*() {
          // Signal Registry.unregister waiters that this dependent finished unloading.
          yield* Deferred.succeed(unloaded, void 0)
          yield* registry.unregisterDependent(tag, child.id)
        }),
      { concurrency: "unbounded" }
    )
  }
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
  Effect.forever(
    Effect.gen(function*() {
      yield* waitReady(registry, child, node.requirements)

      yield* clearWaitReason(child)
      yield* child.transition("Loading")

      const activeScope = yield* Scope.fork(child.scope)

      const exit = yield* Effect.exit(load(registry, node, activeScope))
      if (Exit.isFailure(exit)) {
        yield* Scope.close(activeScope, exit)
        yield* child.transition("Failed")
        return yield* Effect.failCause(exit.cause)
      }
      yield* child.transition("Active")

      const tickets = yield* registerDependent(registry, child, node)

      yield* waitUntil(registry, node.requirements, false)

      yield* child.transition("Unloading")
      yield* Scope.close(activeScope, Exit.void)
      const unloadExit = yield* Effect.exit(unload(registry, node))
      if (Exit.isFailure(unloadExit)) {
        yield* child.transition("Failed")
        return yield* Effect.failCause(unloadExit.cause)
      }
      yield* child.transition("Pending")

      yield* completeDependentTickets(registry, child, tickets)
    })
  )
