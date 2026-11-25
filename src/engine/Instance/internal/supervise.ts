import { Deferred, Effect, Exit, Option, Scope, Stream } from "effect"
import * as EngineContext from "../../EngineContext.ts"
import type * as Events from "../../Events.ts"
import type { PluginNode } from "../../Plugin/internal/graph.ts"
import type { PluginService } from "../../Plugin/internal/service.ts"
import * as Registry from "../../Registry/internal/core.ts"
import type { RealmLabel, Registry as RegistryService } from "../../Registry/internal/core.ts"
import { type CommittedView, isStale, missingKeys, snapshot } from "./committed.ts"
import { dispose, type Instance, isHoldRetry } from "./lifecycle.ts"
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
  registry: RegistryService,
  committed: CommittedView
) =>
  Effect.gen(function*() {
    if (yield* isStale(registry, committed)) {
      return
    }
    yield* registry.changes.pipe(
      Stream.mapEffect(() => isStale(registry, committed)),
      Stream.filter((stale) => stale),
      Stream.take(1),
      Stream.runDrain
    )
  })

const clearWaitReason = (child: Instance) => child.updateWaitReason(Option.none())

/** Pending: watch Registry, update waitReason, until deps are ready. */
const waitReady = (
  registry: RegistryService,
  child: Instance,
  requirements: Requirements,
  ctx: EngineContext.EngineContext
) =>
  Effect.gen(function*() {
    const initial = yield* missingKeys(registry, requirements, ctx)
    if (initial.length === 0) {
      yield* child.updateWaitReason(Option.none())
      return
    }
    yield* child.updateWaitReason(Option.some(`waiting for service ${initial.join(", ")}`))
    yield* registry.changes.pipe(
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
  })

const registerDependent = Effect.fnUntraced(
  function*(
    registry: RegistryService,
    child: Instance,
    node: PluginNode<any, any, any>,
    ctx: EngineContext.EngineContext
  ) {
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

/** Idempotent: safe if Scope finalizer already ran (dispose) or supervise closed lifetime. */
const completeTicket = Effect.fnUntraced(
  function*(registry: RegistryService, child: Instance, ticket: Ticket) {
    if (!(yield* Deferred.isDone(ticket.unloaded))) {
      // Signal Registry.unregister waiters that this dependent finished unloading.
      yield* Deferred.succeed(ticket.unloaded, void 0)
    }
    yield* registry.unregisterDependent(ticket.tag, child.id, ticket.realm)
  }
)

const completeDependentTickets = Effect.fnUntraced(
  function*(
    registry: RegistryService,
    child: Instance,
    tickets: Array<Ticket>
  ) {
    yield* Effect.forEach(
      tickets,
      (ticket) => completeTicket(registry, child, ticket),
      { concurrency: "unbounded" }
    )
  }
)

/**
 * Per-node lifecycle loop:
 * Pending → (deps ready) → Loading → Active → (deps lost) → Unloading → Pending → …
 *
 * Nodes with no requirements stay Active until the supervise fiber is interrupted.
 *
 * L-Unload: Effect Scope finalizers are LIFO. Ticket finalizers must be registered
 * on `lifetime` **before** `activeScope` is forked, so close order is:
 * nested effects first → then `unloaded` tickets (Cordis `_unload` waiters).
 */
export const supervise = (
  registry: RegistryService,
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

      const lifetime = yield* Scope.fork(child.scope)
      // Tickets before fork(activeScope): LIFO close runs close(active) first.
      const tickets = yield* registerDependent(registry, child, node, ctx)
      yield* Effect.forEach(
        tickets,
        (ticket) => Scope.addFinalizer(lifetime, completeTicket(registry, child, ticket)),
        { concurrency: 1 }
      )
      const activeScope = yield* Scope.fork(lifetime)
      const committed = yield* snapshot(registry, node.requirements, ctx)

      const exit = yield* Effect.exit(
        load(registry, node, activeScope, committed, ctx, events, child)
      )
      if (Exit.isFailure(exit)) {
        yield* Scope.close(lifetime, exit)
        yield* child.transition("Failed")
        // Cordis sticky failure: park until facade clears holdRetry (update/restart).
        // Native graphs never set the hold, so Registry refresh still re-enters.
        if (isHoldRetry(child)) {
          while (isHoldRetry(child)) {
            yield* Effect.sleep("5 millis")
          }
          return
        }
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

      yield* waitUntilStale(registry, committed)

      yield* child.transition("Unloading")
      // Cordis `_unload`: wait owned-slot dependents before own effect disposers.
      yield* registry.awaitOwnerDependents(child.id)
      // Nested `ctx.use` children are Instance forks, not lifetime effects — dispose
      // them before completing inject tickets so ancestor L-Unload retains services.
      const nested = yield* child.children
      for (const kid of nested) {
        yield* dispose(kid).pipe(Effect.provideService(Registry.Registry, registry as RegistryService))
      }
      yield* Scope.close(lifetime, Exit.void)
      const unloadExit = yield* Effect.exit(unload(registry, node, ctx))
      if (Exit.isFailure(unloadExit)) {
        yield* child.transition("Failed")
        return yield* Effect.failCause(unloadExit.cause)
      }
      yield* child.transition("Pending")

      // Idempotent if lifetime finalizers already completed tickets.
      yield* completeDependentTickets(registry, child, tickets)
    })
  )
