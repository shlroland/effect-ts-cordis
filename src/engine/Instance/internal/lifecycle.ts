import { Effect, Exit, Option, Predicate, Ref, Schema, Scope } from "effect"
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
  readonly transition: (to: InstanceStatus) => Effect.Effect<void, IllegalInstanceTransition>
  readonly children: Effect.Effect<ReadonlyArray<Instance>>
  readonly registerChild: (child: Instance) => Effect.Effect<void>
  readonly updateWaitReason: (reason: string | Option.Option<string>) => Effect.Effect<void>
}

export const createInstance = Effect.fnUntraced(function*(
  options: CreateInstanceOptions
): Effect.fn.Return<Instance> {
  const scope = yield* Option.match(Option.fromUndefinedOr(options.parent), {
    onNone: () => Scope.make("sequential"),
    onSome: (parent) => Scope.fork(parent.scope)
  })
  const statusRef = yield* Ref.make<InstanceStatus>("Pending")
  const waitReasonRef = yield* Ref.make<Option.Option<string>>(Option.none())
  const childrenRef = yield* Ref.make<ReadonlyArray<Instance>>([])

  yield* Scope.addFinalizer(scope, Ref.set(statusRef, "Disposed"))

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
  })

  const instance: Instance = {
    id: InstanceId.makeInstanceId(),
    name: options.name,
    scope,
    status: Ref.get(statusRef),
    waitReason: Ref.get(waitReasonRef),
    transition,
    children: Ref.get(childrenRef),
    registerChild: (child) => Ref.update(childrenRef, (children) => [...children, child]),
    updateWaitReason: (reason) =>
      Ref.set(
        waitReasonRef,
        Predicate.isString(reason) ? Option.some(reason) : reason
      )
  }

  if (options.parent !== undefined) {
    yield* options.parent.registerChild(instance)
  }

  return instance
})

export const dispose = Effect.fnUntraced(function*(instance: Instance): Effect.fn.Return<void> {
  const current = yield* instance.status
  if (current === "Disposed") {
    return
  }
  yield* Scope.close(instance.scope, Exit.void)
})
