import { Effect, Exit, Option, Predicate, PubSub, Ref, Schema, Scope, Stream } from "effect"
import * as Registry from "../../Registry/internal/core.ts"
import * as InstanceId from "./id.ts"

export const InstanceStatus = Schema.Literals([
  "Pending",
  "Loading",
  "Active",
  "Unloading",
  "Failed",
  "Disposed"
])
export type InstanceStatus = typeof InstanceStatus.Type

export class IllegalInstanceTransition
  extends Schema.TaggedError<IllegalInstanceTransition>()("IllegalInstanceTransition", {
    name: Schema.String,
    from: InstanceStatus,
    to: InstanceStatus
  })
{}

const AllowTransitionRecord: Record<InstanceStatus, Array<InstanceStatus>> = {
  Pending: ["Loading"],
  Loading: ["Active", "Failed"],
  Active: ["Unloading"],
  Unloading: ["Pending", "Loading"],
  Failed: ["Loading"],
  Disposed: []
}

const canTransition = (from: InstanceStatus, to: InstanceStatus): boolean => AllowTransitionRecord[from].includes(to)

/** Broadcast facts about one Instance (no Cordis / facade names). */
export type InstanceLifecycleEvent =
  | { readonly _tag: "Created" }
  | {
    readonly _tag: "StatusChanged"
    readonly from: InstanceStatus
    readonly to: InstanceStatus
  }

export interface CreateInstanceOptions {
  readonly name: string
  /** If set, child Scope is forked from this; parent close cascades. */
  readonly parent?: Instance | undefined
}

export interface Instance {
  readonly id: InstanceId.InstanceId
  readonly name: string
  readonly scope: Scope.Closeable
  readonly status: Effect.Effect<InstanceStatus>
  /** Why this Instance is Pending (e.g. missing service). `None` when not waiting. */
  readonly waitReason: Effect.Effect<Option.Option<string>>
  /**
   * Lifecycle broadcast: `Created`, then `StatusChanged` (incl. → `Disposed`).
   * PubSub replay lets late subscribers catch up (e.g. facade after `use`).
   */
  readonly lifecycle: Stream.Stream<InstanceLifecycleEvent>
  readonly transition: (to: InstanceStatus) => Effect.Effect<void, IllegalInstanceTransition>
  readonly children: Effect.Effect<ReadonlyArray<Instance>>
  readonly registerChild: (child: Instance) => Effect.Effect<void>
  readonly updateWaitReason: (reason: string | Option.Option<string>) => Effect.Effect<void>
}

/** Internal: mark Disposed + publish before Scope close. */
const disposeAnnounce = new WeakMap<Instance, Effect.Effect<void>>()

/**
 * Instances currently inside {@link dispose} (incl. child cascade).
 * Bridge inject may still resolve services while status is already `Disposed`
 * but Scope finalizers / effect cleanup are running (Cordis Unloading window).
 */
const disposingInstances = new WeakSet<Instance>()

/**
 * Cordis sticky-failure hold: supervise must not auto-retry on Registry refresh
 * until the facade clears the hold (`fiber.update` / `restart`).
 */
const holdRetryInstances = new WeakSet<Instance>()

export const isDisposing = (instance: Instance): boolean => disposingInstances.has(instance)

export const setHoldRetry = (instance: Instance, hold: boolean): void => {
  if (hold) {
    holdRetryInstances.add(instance)
  } else {
    holdRetryInstances.delete(instance)
  }
}

export const isHoldRetry = (instance: Instance): boolean => holdRetryInstances.has(instance)

export const make = Effect.fnUntraced(function*(
  options: CreateInstanceOptions
): Effect.fn.Return<Instance> {
  const scope = yield* Option.match(Option.fromUndefinedOr(options.parent), {
    onNone: () => Scope.make("sequential"),
    onSome: (parent) => Scope.fork(parent.scope)
  })
  const statusRef = yield* Ref.make<InstanceStatus>("Pending")
  const waitReasonRef = yield* Ref.make<Option.Option<string>>(Option.none())
  const childrenRef = yield* Ref.make<ReadonlyArray<Instance>>([])
  const disposeAnnounced = yield* Ref.make(false)
  const id = InstanceId.makeInstanceId()
  const hub = yield* PubSub.unbounded<InstanceLifecycleEvent>({ replay: 32 })

  let self: Instance

  const transition = Effect.fnUntraced(function*(to: InstanceStatus) {
    const current = yield* Ref.get(statusRef)
    if (!canTransition(current, to)) {
      return yield* new IllegalInstanceTransition({
        name: options.name,
        from: current,
        to
      })
    }
    yield* Ref.set(statusRef, to)
    yield* PubSub.publish(hub, { _tag: "StatusChanged", from: current, to })
  })

  const announceDispose = Effect.gen(function*() {
    if (yield* Ref.get(disposeAnnounced)) {
      return
    }
    yield* Ref.set(disposeAnnounced, true)
    const from = yield* Ref.get(statusRef)
    yield* Ref.set(statusRef, "Disposed")
    yield* PubSub.publish(hub, { _tag: "StatusChanged", from, to: "Disposed" })
  })

  self = {
    id,
    name: options.name,
    scope,
    status: Ref.get(statusRef),
    waitReason: Ref.get(waitReasonRef),
    lifecycle: Stream.fromPubSub(hub),
    transition,
    children: Ref.get(childrenRef),
    registerChild: (child) => Ref.update(childrenRef, (children) => [...children, child]),
    updateWaitReason: (reason) =>
      Ref.set(
        waitReasonRef,
        Predicate.isString(reason) ? Option.some(reason) : reason
      )
  }

  disposeAnnounce.set(self, announceDispose)
  // Announce Disposed before child scopes close; shut down hub after so
  // lifecycle subscribers can still drain the terminal StatusChanged.
  yield* Scope.addFinalizer(
    scope,
    announceDispose.pipe(Effect.andThen(PubSub.shutdown(hub)))
  )

  if (options.parent !== undefined) {
    yield* options.parent.registerChild(self)
  }

  yield* PubSub.publish(hub, { _tag: "Created" })

  return self
})

export const dispose = Effect.fnUntraced(function*(instance: Instance): Effect.fn.Return<void> {
  const current = yield* instance.status
  if (current === "Disposed") {
    return
  }
  disposingInstances.add(instance)
  try {
    const children = yield* instance.children
    for (const child of children) {
      yield* dispose(child)
    }
    // Cordis `_unload`: await owned dependents while still Active so consumers
    // can read services during their effect drain (strict get checks owner status).
    // Optional — bridge/engine tests may dispose without Registry in ambient R.
    const registry = yield* Effect.serviceOption(Registry.Registry)
    if (Option.isSome(registry)) {
      yield* registry.value.awaitOwnerDependents(instance.id)
    }
    // Cordis Active dispose: ACTIVE → UNLOADING → DISPOSED on internal/status.
    const statusNow = yield* instance.status
    if (statusNow === "Active") {
      yield* instance.transition("Unloading").pipe(Effect.ignore)
    }
    const announce = disposeAnnounce.get(instance)
    if (announce !== undefined) {
      yield* announce
      // Let lifecycle Stream subscribers (forkIn Instance.scope) observe Unloading
      // / Disposed and emit Cordis `internal/status` before Scope.close interrupts
      // them and shuts down the PubSub (finalizer runs announce again as a no-op).
      yield* Effect.yieldNow
      yield* Effect.yieldNow
    }
    yield* Scope.close(instance.scope, Exit.void)
  } finally {
    disposingInstances.delete(instance)
  }
})
