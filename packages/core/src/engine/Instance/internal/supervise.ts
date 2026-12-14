import { Cause, Deferred, Effect, Exit, Option, Scope, Stream } from "effect"
import type * as Events from "../../Events.ts"
import * as MountSettings from "../../MountSettings.ts"
import type { PluginNode } from "../../Plugin/internal/graph.ts"
import * as Registry from "../../Registry/internal/core.ts"
import type { Registry as RegistryService } from "../../Registry/internal/core.ts"
import { activationGuard, type CommittedView, isStale, missingKeys, readRevision, snapshot } from "./committed.ts"
import { Cleanup, CurrentLoad, trackProviders } from "./current.ts"
import { activateIf, closeLoad, dispose, type Instance, isDisposeRequested, isHoldRetry, newLoad } from "./lifecycle.ts"
import { load } from "./load.ts"

type Requirements = PluginNode<any, any, any>["requirements"]

// Capture a failure from the operation. Restoring interruptibility propagates cancellation of the supervisor itself.
const attemptExit = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) => Effect.exit(restore(operation)))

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
  settings: MountSettings.MountSettings,
  changes: Stream.Stream<number>
) =>
  Effect.gen(function*() {
    if (yield* isStale(registry, committed, settings)) {
      return
    }
    yield* changes.pipe(
      Stream.mapEffect(() => isStale(registry, committed, settings)),
      Stream.filter((stale) => stale),
      Stream.take(1),
      Stream.runDrain
    )
  })

const clearWaitReason = (child: Instance) => child.updateWaitReason(Option.none())

// Status is committed before taps run. A broken observer must not strand tickets or reload callers.
const transition = (
  child: Instance,
  to: "Pending" | "Loading" | "Unloading" | "Failed",
  cause?: Cause.Cause<unknown>
) => child.transition(to, cause).pipe(Effect.catchDefect((defect) => Effect.logError(defect)))

const activateWhenReady = Effect.fnUntraced(function*(
  registry: RegistryService,
  child: Instance,
  committed: CommittedView,
  settings: MountSettings.MountSettings
) {
  if (committed.length === 0) return yield* Effect.as(child.transition("Active"), true)
  const read = readRevision(registry)
  let revision = yield* read
  while (true) {
    const stale = yield* isStale(registry, committed, settings)
    if (!stale && (yield* activateIf(child, activationGuard(registry, committed, settings, revision)))) return true
    const next = yield* read
    if (next === revision) return false
    revision = next
    // Recheck strict owner status for this load when a change overlapped the previous pass.
    yield* Effect.yieldNow
  }
})

/** Pending: watch Registry, update waitReason, until deps are ready. */
const waitReady = (
  registry: RegistryService,
  child: Instance,
  requirements: Requirements,
  settings: MountSettings.MountSettings,
  changes: Stream.Stream<number>
) =>
  Effect.gen(function*() {
    const initial = yield* missingKeys(registry, requirements, settings)
    if (initial.length === 0) {
      yield* child.updateWaitReason(Option.none())
      return
    }
    yield* child.updateWaitReason(Option.some(`waiting for service ${initial.join(", ")}`))
    yield* child.reload.complete(Exit.void)
    yield* changes.pipe(
      Stream.mapEffect(() => missingKeys(registry, requirements, settings)),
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
  function*(
    registry: RegistryService,
    child: Instance,
    node: PluginNode<any, any, any>,
    settings: MountSettings.MountSettings,
    changes: Stream.Stream<number>
  ) {
    while (true) {
      const depsReady = yield* Effect.raceFirst(
        Effect.as(waitReady(registry, child, node.requirements, settings, changes), true),
        Effect.as(child.reload.wait, false)
      )
      if (depsReady) break
      yield* child.reload.begin
      const missing = yield* missingKeys(registry, node.requirements, settings)
      // Deps are ready and a newer config is queued. Load it; do not settle the update yet.
      if (missing.length === 0) break
      yield* child.updateWaitReason(`waiting for service ${missing.join(", ")}`)
      if ((yield* child.status) === "Failed") yield* transition(child, "Pending")
      yield* child.reload.complete(Exit.void)
    }
  }
)

const failAndWait = Effect.fnUntraced(
  function*(changes: Stream.Stream<number>, child: Instance, cause: Cause.Cause<unknown>) {
    const revision = yield* Stream.runHead(changes)
    reportLoadFailure(child, cause)
    yield* transition(child, "Failed", cause)
    yield* child.reload.complete(Exit.failCause(cause))
    const retry = changes.pipe(
      Stream.filter((next) => !Option.contains(revision, next)),
      Stream.take(1),
      Stream.runDrain
    )
    yield* isHoldRetry(child) ? child.reload.wait : Effect.raceFirst(child.reload.wait, retry)
  }
)

const registerDependents = (
  registry: RegistryService,
  child: Instance,
  requirements: Requirements,
  settings: MountSettings.MountSettings
) =>
  Effect.forEach(requirements, (tag) =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        const unloaded = yield* Deferred.make<void>()
        const realm = MountSettings.realmFor(settings, tag.pluginKey)
        yield* registry.registerDependent(tag, { id: child.id, unloaded }, realm)
        return { tag, unloaded, realm }
      }),
      (ticket) =>
        Effect.gen(function*() {
          yield* Deferred.succeed(ticket.unloaded, void 0)
          yield* registry.unregisterDependent(ticket, child)
        })
    ), { discard: true })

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
  settings: MountSettings.MountSettings,
  events: Events.Events,
  changes: Stream.Stream<number>
) =>
  Effect.forever(
    Effect.gen(function*() {
      // Cordis `_reload` yields once before execute, so update() calls in the same turn land first.
      yield* Effect.promise(() => Promise.resolve())
      const ready = yield* attemptExit(awaitRequirements(registry, child, node, settings, changes))
      // Preparing a coalesced request may throw synchronously. Settle its
      // waiters through the same failure path as setup and keep supervising.
      const prepared = yield* attemptExit(child.reload.begin)
      const result = Exit.isFailure(prepared) ? prepared : ready
      if (Exit.isFailure(result)) {
        yield* clearWaitReason(child)
        if ((yield* child.status) === "Failed") yield* transition(child, "Pending")
        return yield* failAndWait(changes, child, result.cause)
      }

      if (isDisposeRequested(child)) {
        yield* child.reload.complete(Exit.void)
        return yield* Effect.never
      }
      yield* clearWaitReason(child)
      yield* transition(child, "Loading")
      if (isDisposeRequested(child)) {
        yield* child.reload.complete(Exit.void)
        return yield* Effect.never
      }

      const lifetime = yield* newLoad(child)
      // Tickets before fork(activeScope): LIFO close runs close(active) first.
      yield* registerDependents(registry, child, node.requirements, settings).pipe(Scope.provide(lifetime))
      const activeScope = yield* Scope.fork(lifetime)
      const view = yield* attemptExit(Effect.option(snapshot(registry, node.requirements, settings, child.id)))
      if (Exit.isFailure(view)) {
        yield* Scope.close(lifetime, view)
        return yield* failAndWait(changes, child, view.cause)
      }
      if (Option.isNone(view.value)) {
        yield* Scope.close(lifetime, Exit.void)
        yield* transition(child, "Pending")
        yield* child.reload.complete(Exit.void)
        return
      }
      const committed = view.value.value
      yield* trackProviders(
        child.scope,
        activeScope,
        committed.flatMap(({ provider }) => provider === undefined ? [] : [provider])
      )

      // A cancelled load can call dispose from its interruption handler while disposal is awaiting this fiber.
      const loading = new Cleanup(child.scope, undefined)
      let exit = yield* attemptExit(
        load(registry, node, activeScope, committed, settings, events, child).pipe(
          Effect.provideService(CurrentLoad, loading),
          Effect.ensuring(Effect.sync(() => loading.finish()))
        )
      )
      if (Exit.isSuccess(exit)) {
        exit = yield* attemptExit(Effect.gen(function*() {
          // The load runs to the end. A dependency lost or replaced during it
          // never becomes Active; disposers run, then the loop loads again if ready.
          if (yield* activateWhenReady(registry, child, committed, settings)) {
            // Strict inject waiters re-check after owner leaves Loading (Service.init done).
            yield* registry.notify(child.id)
            yield* child.reload.complete(Exit.void)
            yield* Effect.raceFirst(waitUntilStale(registry, committed, settings, changes), child.reload.wait)
          }
        }))
        yield* transition(child, "Unloading")
      }
      // Nested instances own separate scopes. Close them before releasing this load's tickets.
      const closed = yield* closeLoad(
        child,
        registry.withOwnerDrain(
          child.id,
          Effect.gen(function*() {
            const exits = yield* Effect.forEach(
              yield* child.children,
              (kid) => Effect.exit(dispose(kid).pipe(Effect.provideService(Registry.Registry, registry))),
              { concurrency: "unbounded" }
            )
            exits.push(yield* Effect.exit(Scope.close(lifetime, exit)))
            return Exit.asVoidAll(exits)
          })
        )
      )
      if (Exit.isFailure(closed)) yield* Effect.logError(closed.cause)
      if (Exit.isSuccess(exit)) {
        yield* transition(child, "Pending")
        return
      }
      // A newer update is already queued. This load's error is logged and does not fail that update.
      if (child.reload.hasQueued) {
        reportLoadFailure(child, exit.cause)
        child.reload.carry()
        yield* transition(child, "Pending")
        return
      }
      return yield* failAndWait(changes, child, exit.cause)
    })
  )
