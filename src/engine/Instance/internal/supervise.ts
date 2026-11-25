import { Deferred, Effect, Exit, Option, Scope, Stream } from "effect"
import * as EngineContext from "../../EngineContext.ts"
import type * as Events from "../../Events.ts"
import type { PluginNode } from "../../Plugin/internal/graph.ts"
import type { PluginService } from "../../Plugin/internal/service.ts"
import type { RealmLabel, Registry } from "../../Registry/internal/core.ts"
import { type CommittedView, isStale, missingKeys, snapshot } from "./committed.ts"
import type { Instance } from "./lifecycle.ts"
import { load, unload } from "./load.ts"

type Requirements = PluginNode<any, any, any>["requirements"]

interface Ticket {
  readonly tag: PluginService<any>
  readonly unloaded: Deferred.Deferred<void>
  readonly realm: RealmLabel
}

/**
 * Wait until requirements are all present (`ready: true`) or any is missing (`ready: false`).
 * Does not touch Instance / waitReason.
 */
const waitUntilStale = (
  registry: Registry,
  committed: CommittedView
) =>
  registry.changes.pipe(
    Stream.mapEffect(() => isStale(registry, committed)),
    Stream.filter((stale) => stale),
    Stream.take(1),
    Stream.runDrain
  )

const clearWaitReason = (child: Instance) => child.updateWaitReason(Option.none())

/** Pending: watch Registry, update waitReason, until deps are ready. */
const waitReady = (
  registry: Registry,
  child: Instance,
  requirements: Requirements,
  ctx: EngineContext.EngineContext
) =>
  registry.changes.pipe(
    Stream.mapEffect(() => missingKeys(registry, requirements, ctx)),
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
  function*(registry: Registry, child: Instance, node: PluginNode<any, any, any>, ctx: EngineContext.EngineContext) {
    const tickets: Array<Ticket> = yield* Effect.forEach(node.requirements, (tag) =>
      Effect.gen(function*() {
        const unloaded = yield* Deferred.make<void>()
        const realm = EngineContext.realmFor(ctx, tag.pluginKey)
        yield* registry.registerDependent(tag, {
          id: child.id,
          unloaded
        }, realm)
        return { tag, unloaded, realm }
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
      ({ tag, unloaded, realm }) =>
        Effect.gen(function*() {
          // Signal Registry.unregister waiters that this dependent finished unloading.
          yield* Deferred.succeed(unloaded, void 0)
          yield* registry.unregisterDependent(tag, child.id, realm)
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
  node: PluginNode<any, any, any>,
  ctx: EngineContext.EngineContext,
  events: Events.Events
) =>
  Effect.forever(
    Effect.gen(function*() {
      yield* waitReady(registry, child, node.requirements, ctx)

      yield* clearWaitReason(child)
      yield* child.transition("Loading")

      const activeScope = yield* Scope.fork(child.scope)
      const committed = yield* snapshot(registry, node.requirements, ctx)

      const exit = yield* Effect.exit(
        load(registry, node, activeScope, committed, ctx, events, child)
      )
      if (Exit.isFailure(exit)) {
        yield* Scope.close(activeScope, exit)
        yield* child.transition("Failed")
        yield* registry.changes.pipe(
          Stream.drop(1),
          Stream.take(1),
          Stream.runDrain
        )
        return
      }
      yield* child.transition("Active")
      // Strict inject waiters re-check after owner leaves Loading (Service.init done).
      yield* registry.notify()

      const tickets = yield* registerDependent(registry, child, node, ctx)

      yield* waitUntilStale(registry, committed)

      yield* child.transition("Unloading")
      yield* Scope.close(activeScope, Exit.void)
      const unloadExit = yield* Effect.exit(unload(registry, node, ctx))
      if (Exit.isFailure(unloadExit)) {
        yield* child.transition("Failed")
        return yield* Effect.failCause(unloadExit.cause)
      }
      yield* child.transition("Pending")

      yield* completeDependentTickets(registry, child, tickets)
    })
  )
