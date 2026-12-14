import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  Option,
  Predicate,
  PubSub,
  Ref,
  Scheduler,
  Schema,
  Scope,
  Stream
} from "effect"
import * as Registry from "../../Registry/internal/core.ts"
import { Cleanup, CurrentCleanup, CurrentLoad } from "./current.ts"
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
  Pending: ["Loading", "Failed"],
  // Unloading: a finished load whose snapshot is already stale closes its scope
  // without publishing Active.
  Loading: ["Active", "Failed", "Pending", "Unloading"],
  Active: ["Unloading"],
  Unloading: ["Pending", "Loading", "Failed"],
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
  /** Wait for an explicit reload after a load failure. */
  readonly holdRetry?: boolean | undefined
}

interface InstanceState {
  readonly status: InstanceStatus
  readonly waitReason: Option.Option<string>
  readonly failure: Option.Option<Cause.Cause<unknown>>
}

type StatusCallback = (from: InstanceStatus, to: InstanceStatus) => void
type StatusTapGroup = {
  readonly snapshot: (from: InstanceStatus, to: InstanceStatus) => ReadonlyArray<() => void>
}
type StatusTap = StatusCallback | StatusTapGroup

// The Cordis facade attaches its own Promise-based dispose to the same object.
const lifecycleControls = Symbol("Instance.lifecycleControls")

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
  readonly [lifecycleControls]: {
    readonly dispose: Effect.Effect<void>
    readonly disposeAsChild: Effect.Effect<void>
    readonly newLoad: Effect.Effect<Scope.Closeable>
    readonly closeLoad: <A>(close: Effect.Effect<A>) => Effect.Effect<A>
    readonly isDisposing: () => boolean
    readonly requestDispose: () => void
    readonly isDisposeRequested: () => boolean
    readonly setHoldRetry: (hold: boolean) => void
    readonly isHoldRetry: () => boolean
    readonly tapStatus: (tap: StatusTap) => () => void
    readonly activateIf: (guard: Effect.Effect<() => boolean>) => Effect.Effect<boolean, IllegalInstanceTransition>
  }
}

export const tapStatusGroup = (instance: Instance, group: StatusTapGroup): () => void =>
  instance[lifecycleControls].tapStatus(group)

/** Run `tap` synchronously inside status changes, before the current turn yields. */
export const tapStatus = (instance: Instance, tap: StatusCallback): () => void =>
  instance[lifecycleControls].tapStatus(tap)

export const activateIf = (instance: Instance, guard: Effect.Effect<() => boolean>) =>
  instance[lifecycleControls].activateIf(guard)

export const isDisposing = (instance: Instance): boolean => instance[lifecycleControls].isDisposing()

/** Mark an instance so a not-yet-started load will not run its body. */
export const requestDispose = (instance: Instance): void => instance[lifecycleControls].requestDispose()

export const isDisposeRequested = (instance: Instance): boolean => instance[lifecycleControls].isDisposeRequested()

export const setHoldRetry = (instance: Instance, hold: boolean): void => instance[lifecycleControls].setHoldRetry(hold)

export const isHoldRetry = (instance: Instance): boolean => instance[lifecycleControls].isHoldRetry()

export const dispose = (instance: Instance): Effect.Effect<void> => instance[lifecycleControls].dispose

export const newLoad = (instance: Instance) => instance[lifecycleControls].newLoad

export const closeLoad = <A>(instance: Instance, close: Effect.Effect<A>) =>
  instance[lifecycleControls].closeLoad(close)

const containsCleanup = Effect.fnUntraced(function*(children: ReadonlyArray<Instance>, cleanup: Cleanup) {
  const pending = [...children]
  const visited = new Set<Instance>()
  while (pending.length > 0) {
    const child = pending.pop()!
    if (visited.has(child)) continue
    if (cleanup.contains(child.scope)) return true
    visited.add(child)
    for (const nested of yield* child.children) pending.push(nested)
  }
  return false
})

export const make = Effect.fnUntraced(function*(
  options: CreateInstanceOptions
): Effect.fn.Return<Instance> {
  const scope = yield* Option.match(Option.fromUndefinedOr(options.parent), {
    onNone: () => Scope.make("sequential"),
    onSome: (parent) => Scope.fork(parent.scope)
  })
  let state: InstanceState = {
    status: "Pending",
    waitReason: Option.none(),
    failure: Option.none()
  }
  const states = yield* PubSub.unbounded<InstanceState>({ replay: 1 })
  yield* PubSub.publish(states, state)
  const reload = makeReload(options.name)
  const childrenRef = yield* Ref.make<ReadonlyArray<Instance>>([])
  const id = InstanceId.makeInstanceId()
  const hub = yield* PubSub.unbounded<InstanceLifecycleEvent>({ replay: 32 })
  const status = Effect.sync(() => state.status)
  const children = Ref.get(childrenRef)

  let statusTaps: Array<StatusTap> = []
  let disposeRequested = false
  let closingLoad: Cleanup | undefined
  let holdRetry = options.holdRetry ?? false
  let disposal: { readonly completion: Deferred.Deferred<void>; readonly cleanup: Cleanup } | undefined

  const publishState = (next: InstanceState) => {
    state = next
    PubSub.publishUnsafe(states, next)
  }

  // A PubSub subscriber or status tap can synchronously request the next transition.
  // Finish notifying the current change before validating the nested request.
  let notifications: Iterator<() => void> | undefined
  const finishNotifications = () => {
    const pending = notifications
    if (pending === undefined) return
    // A tap can catch an error from a nested flush. Keep the iterator open for its caller.
    let failure: { error: unknown } | undefined
    for (let step = pending.next(); !step.done; step = pending.next()) {
      try {
        step.value()
      } catch (error) {
        failure ??= { error }
      }
    }
    if (failure !== undefined) throw failure.error
  }

  function* statusNotifications(from: InstanceStatus, to: InstanceStatus, taps: ReadonlyArray<StatusTap>) {
    yield () => PubSub.publishUnsafe(hub, { _tag: "StatusChanged", from, to })
    for (const tap of taps) {
      if (typeof tap === "function") yield () => tap(from, to)
      else yield* tap.snapshot(from, to)
    }
  }

  const publishStatus = (next: InstanceState) => {
    notifications = statusNotifications(state.status, next.status, statusTaps.slice())
    try {
      publishState(next)
      finishNotifications()
    } finally {
      notifications = undefined
    }
  }

  const transitionWhen = Effect.fnUntraced(function*(
    to: InstanceStatus,
    failure?: Cause.Cause<unknown>,
    activationGuard?: Effect.Effect<() => boolean>
  ) {
    finishNotifications()
    if (activationGuard !== undefined) {
      const current = yield* activationGuard
      if (!current()) return false
    }
    if (!canTransition(state.status, to)) {
      return yield* new IllegalInstanceTransition({
        name: options.name,
        from: state.status,
        to
      })
    }
    const next = {
      ...state,
      status: to,
      failure: to === "Failed" ? Option.fromUndefinedOr(failure) : Option.none()
    }
    // A supervisor has already committed Active. Tap failures cannot undo that load.
    if (activationGuard === undefined) publishStatus(next)
    else yield* Effect.sync(() => publishStatus(next)).pipe(Effect.catchDefect((error) => Effect.logError(error)))
    return true
  })

  const transition = (to: InstanceStatus, failure?: Cause.Cause<unknown>) => Effect.asVoid(transitionWhen(to, failure))

  const announceDispose = Effect.sync(() => {
    finishNotifications()
    if (state.status !== "Disposed") publishStatus({ ...state, status: "Disposed", waitReason: Option.none() })
  })

  const ownerRegistry = yield* Effect.serviceOption(Registry.Registry)
  const disposeInstance = Effect.gen(function*() {
    if ((yield* status) === "Disposed") return
    const siblings = yield* children
    const dispatcher = yield* Effect.withFiberSucceed((fiber) =>
      siblings.length > 1 && fiber.cache.scheduler.executionMode === "sync"
        ? fiber.currentDispatcher
        : undefined
    )
    const exits = yield* Effect.forEach(siblings, (child) => {
      const shutdown = Effect.exit(child[lifecycleControls].disposeAsChild)
      if (dispatcher === undefined) return shutdown
      return Effect.withFiber((worker) => {
        // runSync drains only its caller's dispatcher. Let it drain this sibling's queued work too.
        dispatcher.scheduleTask(() => worker.currentDispatcher.flush(), 0)
        return shutdown
      })
    }, { concurrency: siblings.length })
    yield* Ref.update(childrenRef, (registered) => {
      if (registered.length === 0) return registered
      const disposed = new Set(siblings)
      return registered.filter((child) => !disposed.has(child))
    })
    // Keep owned services available until consumers finish their cleanup.
    const registry = Option.isSome(ownerRegistry) ? ownerRegistry : yield* Effect.serviceOption(Registry.Registry)
    const close = Effect.gen(function*() {
      if ((yield* status) === "Active") {
        yield* transition("Unloading").pipe(Effect.ignore)
      }
    }).pipe(
      Effect.ensuring(announceDispose),
      Effect.ensuring(Effect.gen(function*() {
        // Give status observers a turn before closing their scopes.
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        yield* Scope.close(scope, Exit.void)
      }))
    )
    exits.push(yield* Effect.exit(Option.isSome(registry) ? registry.value.withOwnerDrain(id, close) : close))
    return yield* Exit.asVoidAll(exits)
  })

  const disposeEffect = (cascade: boolean) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const caller = (yield* CurrentCleanup) ?? (yield* CurrentLoad)
        const fromCleanup = caller !== undefined && (caller.contains(scope)
          || (!cascade && (yield* containsCleanup(yield* children, caller))))
        disposeRequested = true
        // Disposed can be announced while Scope finalizers are still running.
        if (disposal !== undefined) {
          if (fromCleanup) return
          return yield* disposal.cleanup.join(caller, restore(Deferred.await(disposal.completion)))
        }
        const completion = Deferred.makeUnsafe<void>()
        // A separately started child can already be cleaning up when its parent joins.
        const cleanup = new Cleanup(scope, fromCleanup ? undefined : caller)
        disposal = { completion, cleanup }
        const run = disposeInstance.pipe(
          Effect.provideService(CurrentCleanup, cleanup),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              cleanup.finish()
              disposal = undefined
              Deferred.doneUnsafe(completion, exit)
            })
          )
        )
        // A child initiating its ancestor's disposal must return so the ancestor can join it.
        if (fromCleanup) {
          yield* Effect.forkDetach(run, { startImmediately: true, uninterruptible: true })
        } else {
          yield* run
        }
      })
    )

  const self: Instance = {
    id,
    name: options.name,
    scope,
    status,
    waitReason: Effect.sync(() => state.waitReason),
    states: Stream.fromPubSub(states),
    reload,
    lifecycle: Stream.fromPubSub(hub),
    transition,
    children,
    registerChild: (child) =>
      Ref.modify(
        childrenRef,
        (children) =>
          disposeRequested || closingLoad !== undefined || state.status === "Unloading" || scope.state._tag === "Closed"
            ? [dispose(child), children]
            : [Effect.void, [...children, child]]
      ).pipe(Effect.flatten),
    removeChild: (child) => Ref.update(childrenRef, (children) => children.filter((entry) => entry !== child)),
    updateWaitReason: (reason) =>
      Effect.sync(() => {
        if (state.status === "Disposed") return
        publishState({
          ...state,
          waitReason: Predicate.isString(reason) ? Option.some(reason) : reason
        })
      }),
    [lifecycleControls]: {
      dispose: disposeEffect(false),
      disposeAsChild: disposeEffect(true),
      newLoad: Effect.suspend(() => Scope.fork(loads)),
      // A failed load runs cleanup while still Loading. Stop admitting children before taking the snapshot.
      closeLoad: (close) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            closingLoad = new Cleanup(scope, undefined)
            return closingLoad
          }),
          (cleanup) => Effect.provideService(close, CurrentCleanup, cleanup),
          (cleanup) =>
            Effect.sync(() => {
              cleanup.finish()
              closingLoad = undefined
            })
        ),
      isDisposing: () => disposal !== undefined,
      requestDispose: () => {
        disposeRequested = true
      },
      isDisposeRequested: () => disposeRequested,
      setHoldRetry: (hold) => {
        holdRetry = hold
      },
      isHoldRetry: () => holdRetry,
      tapStatus: (tap) => {
        statusTaps.push(tap)
        return () => {
          statusTaps = statusTaps.filter((entry) => entry !== tap)
        }
      },
      activateIf: (guard) =>
        transitionWhen("Active", undefined, guard).pipe(
          Effect.provideService(Scheduler.PreventSchedulerYield, true)
        )
    }
  }

  // Announce Disposed before child scopes close; shut down hub after so
  // lifecycle subscribers can still drain the terminal StatusChanged.
  yield* Scope.addFinalizer(
    scope,
    announceDispose.pipe(Effect.ensuring(reload.close), Effect.ensuring(PubSub.shutdown(hub)))
  )

  if (options.parent !== undefined) {
    const parent = options.parent
    yield* parent.registerChild(self)
    yield* Scope.addFinalizer(scope, parent.removeChild(self))
  }

  // LIFO: stop the supervisor (forkIn), release its loads, then remove the child from its parent.
  const loads = yield* Scope.fork(scope)
  yield* PubSub.publish(hub, { _tag: "Created" })

  return self
})
