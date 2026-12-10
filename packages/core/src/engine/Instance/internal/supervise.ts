import { Cause, Deferred, Effect, Exit, Option, Scope, Stream } from "effect"
import * as EngineContext from "../../EngineContext.ts"
import type * as Events from "../../Events.ts"
import type { PluginNode } from "../../Plugin/internal/graph.ts"
import type { PluginService } from "../../Plugin/internal/service.ts"
import * as Registry from "../../Registry/internal/core.ts"
import type { RealmLabel, Registry as RegistryService } from "../../Registry/internal/core.ts"
import { type CommittedView, isStale, missingKeys, snapshot } from "./committed.ts"
import { dispose, type Instance, isDisposeRequested, isHoldRetry } from "./lifecycle.ts"
import { load } from "./load.ts"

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
const reportLoadFailure = (child: Instance, cause: Cause.Cause<unknown>) => {
  const parent = (child as {
    readonly parent?: { readonly logger?: { readonly error: (reason: unknown) => void } }
  }).parent
  parent?.logger?.error(Cause.squash(cause))
}

const waitUntilStale = (
  registry: RegistryService,
  committed: CommittedView,
  ctx: EngineContext.EngineContext
) =>
  Effect.gen(function*() {
    if (yield* isStale(registry, committed, ctx)) {
      return
    }
    yield* registry.changes.pipe(
      Stream.mapEffect(() => isStale(registry, committed, ctx)),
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

const awaitRequirements = Effect.fnUntraced(
  function*(registry: RegistryService, child: Instance, requirements: Requirements, ctx: EngineContext.EngineContext) {
    const ready = waitReady(registry, child, requirements, ctx)
    while (true) {
      const depsReady = yield* Effect.raceFirst(
        Effect.as(ready, true),
        Effect.as(child.reload.wait, false)
      )
      if (depsReady) break
      yield* child.reload.begin
      const missing = yield* missingKeys(registry, requirements, ctx)
      // Deps are ready and a newer config is queued. Load it; do not settle the update yet.
      if (missing.length === 0) break
      yield* child.updateWaitReason(`waiting for service ${missing.join(", ")}`)
      if ((yield* child.status) === "Failed") yield* child.transition("Pending")
      yield* child.reload.complete(Exit.void)
    }
  }
)

const failAndWait = Effect.fnUntraced(
  function*(registry: RegistryService, child: Instance, cause: Cause.Cause<unknown>) {
    const revision = yield* Stream.runHead(registry.changes)
    reportLoadFailure(child, cause)
    yield* child.transition("Failed", cause)
    yield* child.reload.complete(Exit.failCause(cause))
    const retry = registry.changes.pipe(
      Stream.filter((next) => !Option.contains(revision, next)),
      Stream.take(1),
      Stream.runDrain
    )
    yield* isHoldRetry(child) ? child.reload.wait : Effect.raceFirst(child.reload.wait, retry)
  }
)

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

/**
 * Per-node lifecycle loop:
 * Pending → (deps ready) → Loading → Active → (deps lost) → Unloading → Pending → …
 * A load that finishes against a stale snapshot skips Active and unloads.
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
      // Cordis `_reload` yields once before execute, so update() calls in the same turn land first.
      yield* Effect.promise(() => Promise.resolve())
      const ready = yield* Effect.exit(awaitRequirements(registry, child, node.requirements, ctx))
      if (Exit.isFailure(ready)) {
        if (Cause.hasInterruptsOnly(ready.cause)) return yield* Effect.failCause(ready.cause)
        yield* clearWaitReason(child)
        if ((yield* child.status) === "Failed") yield* child.transition("Pending")
        yield* child.reload.begin
        return yield* failAndWait(registry, child, ready.cause)
      }
      yield* child.reload.begin

      if (isDisposeRequested(child)) {
        yield* child.reload.complete(Exit.void)
        return yield* Effect.never
      }
      yield* clearWaitReason(child)
      yield* child.transition("Loading")
      if (isDisposeRequested(child)) {
        yield* child.reload.complete(Exit.void)
        return yield* Effect.never
      }

      const lifetime = yield* Scope.fork(child.scope)
      // Tickets before fork(activeScope): LIFO close runs close(active) first.
      const tickets = yield* registerDependent(registry, child, node, ctx)
      yield* Effect.forEach(
        tickets,
        (ticket) => Scope.addFinalizer(lifetime, completeTicket(registry, child, ticket)),
        { concurrency: 1 }
      )
      const activeScope = yield* Scope.fork(lifetime)
      const view = yield* Effect.exit(snapshot(registry, node.requirements, ctx, child.id))
      if (Exit.isFailure(view)) {
        yield* Scope.close(lifetime, Exit.void)
        yield* child.transition("Pending")
        yield* child.reload.complete(Exit.void)
        return
      }
      const committed = view.value

      const exit = yield* Effect.exit(
        load(registry, node, activeScope, committed, ctx, events, child)
      )
      if (Exit.isSuccess(exit)) {
        // The load runs to the end. A dependency lost or replaced during it
        // never becomes Active; disposers run, then the loop loads again if ready.
        const superseded = yield* isStale(registry, committed, ctx)
        if (!superseded) {
          yield* child.transition("Active")
          // Strict inject waiters re-check after owner leaves Loading (Service.init done).
          yield* registry.notify()
          yield* child.reload.complete(Exit.void)
          yield* Effect.raceFirst(waitUntilStale(registry, committed, ctx), child.reload.wait)
        }
      } else {
        yield* Effect.exit(Scope.close(lifetime, exit))
        // A newer update is already queued. This load's error is logged and does not fail that update.
        if (child.reload.hasQueued) {
          reportLoadFailure(child, exit.cause)
          child.reload.carry()
          yield* child.transition("Pending")
          return
        }
        return yield* failAndWait(registry, child, exit.cause)
      }

      yield* child.transition("Unloading")
      // Cordis `_unload`: wait owned-slot dependents before own effect disposers.
      yield* registry.awaitOwnerDependents(child.id)
      // Nested `ctx.use` children are Instance forks, not lifetime effects — dispose
      // them before completing inject tickets so ancestor L-Unload retains services.
      const nested = yield* child.children
      for (const kid of nested) {
        yield* dispose(kid).pipe(Effect.provideService(Registry.Registry, registry as RegistryService))
      }
      const closed = yield* Effect.exit(Scope.close(lifetime, Exit.void))
      if (Exit.isFailure(closed)) yield* Effect.logError(closed.cause)
      yield* child.transition("Pending")
    })
  )
