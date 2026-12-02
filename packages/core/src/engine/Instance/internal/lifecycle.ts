import {
  type Cause,
  Effect,
  Exit,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schema,
  Scope,
  Stream,
  SubscriptionRef
} from "effect"
import * as Registry from "../../Registry/internal/core.ts"
import * as InstanceId from "./id.ts"
import { makeReload } from "./reload.ts"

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
  // Unloading: a finished load whose snapshot is already stale closes its scope
  // without publishing Active.
  Loading: ["Active", "Failed", "Pending", "Unloading"],
  Active: ["Unloading"],
  Unloading: ["Pending", "Loading"],
  Failed: ["Loading", "Pending"],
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

interface InstanceState {
  readonly status: InstanceStatus
  readonly waitReason: Option.Option<string>
  readonly failure: Option.Option<Cause.Cause<unknown>>
}

export interface Instance {
  readonly id: InstanceId.InstanceId
  readonly name: string
  readonly scope: Scope.Closeable
  readonly status: Effect.Effect<InstanceStatus>
  readonly states: Stream.Stream<InstanceState>
  readonly reload: ReturnType<typeof makeReload>
  /** Why this Instance is Pending (e.g. missing service). `None` when not waiting. */
  readonly waitReason: Effect.Effect<Option.Option<string>>
  /**
   * Lifecycle broadcast: `Created`, then `StatusChanged` (incl. → `Disposed`).
   * PubSub replay lets late subscribers catch up (e.g. facade after `use`).
   */
  readonly lifecycle: Stream.Stream<InstanceLifecycleEvent>
  readonly transition: (
    to: InstanceStatus,
    failure?: Cause.Cause<unknown>
  ) => Effect.Effect<void, IllegalInstanceTransition>
  readonly children: Effect.Effect<ReadonlyArray<Instance>>
  readonly registerChild: (child: Instance) => Effect.Effect<void>
  readonly removeChild: (child: Instance) => Effect.Effect<void>
  readonly updateWaitReason: (reason: string | Option.Option<string>) => Effect.Effect<void>
}

const statusTaps = new WeakMap<Instance, Array<(from: InstanceStatus, to: InstanceStatus) => void>>()

/** Run `tap` synchronously inside status changes, before the current turn yields. */
export const tapStatus = (
  instance: Instance,
  tap: (from: InstanceStatus, to: InstanceStatus) => void
): () => void => {
  const list = statusTaps.get(instance) ?? []
  list.push(tap)
  statusTaps.set(instance, list)
  return () => {
    const current = statusTaps.get(instance)
    if (current === undefined) return
    const next = current.filter((entry) => entry !== tap)
    if (next.length === 0) statusTaps.delete(instance)
    else statusTaps.set(instance, next)
  }
}

const runStatusTaps = (instance: Instance, from: InstanceStatus, to: InstanceStatus) => {
  for (const tap of statusTaps.get(instance) ?? []) tap(from, to)
}
const disposeAnnounce = new WeakMap<Instance, Effect.Effect<void>>()

/**
 * Instances currently inside {@link dispose} (incl. child cascade).
 * Bridge inject may still resolve services while status is already `Disposed`
 * but Scope finalizers / effect cleanup are running (Cordis Unloading window).
 */
const disposingInstances = new WeakSet<Instance>()

/**
 * Set synchronously when disposal is requested, before the dispose effect runs.
 * A fiber queued behind a sibling can see this and skip its body.
 */
const disposeRequested = new WeakSet<Instance>()

/** Instances that recover from failure through an explicit reload request. */
const holdRetryInstances = new WeakSet<Instance>()

export const isDisposing = (instance: Instance): boolean => disposingInstances.has(instance)

/** Mark an instance so a not-yet-started load will not run its body. */
export const requestDispose = (instance: Instance): void => {
  disposeRequested.add(instance)
}

export const isDisposeRequested = (instance: Instance): boolean => disposeRequested.has(instance)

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
  const state = yield* SubscriptionRef.make<InstanceState>({
    status: "Pending",
    waitReason: Option.none(),
    failure: Option.none()
  })
  const reload = makeReload(options.name)
  const childrenRef = yield* Ref.make<ReadonlyArray<Instance>>([])
  const disposeAnnounced = yield* Ref.make(false)
  const id = InstanceId.makeInstanceId()
  const hub = yield* PubSub.unbounded<InstanceLifecycleEvent>({ replay: 32 })

  let self: Instance

  const transition = Effect.fnUntraced(function*(to: InstanceStatus, failure?: Cause.Cause<unknown>) {
    const current = (yield* SubscriptionRef.get(state)).status
    if (!canTransition(current, to)) {
      return yield* new IllegalInstanceTransition({
        name: options.name,
        from: current,
        to
      })
    }
    yield* SubscriptionRef.update(state, (view) => ({
      ...view,
      status: to,
      failure: to === "Failed" ? Option.fromUndefinedOr(failure) : Option.none()
    }))
    yield* PubSub.publish(hub, { _tag: "StatusChanged", from: current, to })
    runStatusTaps(self, current, to)
  })

  const announceDispose = Effect.gen(function*() {
    if (yield* Ref.get(disposeAnnounced)) {
      return
    }
    yield* Ref.set(disposeAnnounced, true)
    const from = (yield* SubscriptionRef.get(state)).status
    yield* SubscriptionRef.update(state, (view) => ({ ...view, status: "Disposed" as const }))
    yield* PubSub.publish(hub, { _tag: "StatusChanged", from, to: "Disposed" })
    runStatusTaps(self, from, "Disposed")
  })

  self = {
    id,
    name: options.name,
    scope,
    status: SubscriptionRef.get(state).pipe(Effect.map((view) => view.status)),
    waitReason: SubscriptionRef.get(state).pipe(Effect.map((view) => view.waitReason)),
    states: SubscriptionRef.changes(state),
    reload,
    lifecycle: Stream.fromPubSub(hub),
    transition,
    children: Ref.get(childrenRef),
    registerChild: (child) => Ref.update(childrenRef, (children) => [...children, child]),
    removeChild: (child) => Ref.update(childrenRef, (children) => children.filter((entry) => entry !== child)),
    updateWaitReason: (reason) =>
      SubscriptionRef.update(state, (view) => ({
        ...view,
        waitReason: Predicate.isString(reason) ? Option.some(reason) : reason
      }))
  }

  disposeAnnounce.set(self, announceDispose)
  // Announce Disposed before child scopes close; shut down hub after so
  // lifecycle subscribers can still drain the terminal StatusChanged.
  yield* Scope.addFinalizer(
    scope,
    announceDispose.pipe(Effect.andThen(reload.close), Effect.andThen(PubSub.shutdown(hub)))
  )

  if (options.parent !== undefined) {
    const parent = options.parent
    yield* parent.registerChild(self)
    yield* Scope.addFinalizer(scope, parent.removeChild(self))
  }

  yield* PubSub.publish(hub, { _tag: "Created" })

  return self
})

export const dispose = Effect.fnUntraced(function*(instance: Instance): Effect.fn.Return<void> {
  requestDispose(instance)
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
