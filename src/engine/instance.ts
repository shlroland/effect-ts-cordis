import { Effect, Exit, Ref, Schema, Scope } from "effect"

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

const canTransition = (from: InstanceStatus, to: InstanceStatus): boolean => {
  return AllowTransitionRecord[from].includes(to)
}

export interface CreateInstanceOptions {
  readonly name: string
}

export interface Instance {
  readonly name: string
  readonly scope: Scope.Closeable
  readonly status: Effect.Effect<InstanceStatus>
  readonly transition: (to: InstanceStatus) => Effect.Effect<void, IllegalInstanceTransition>
}

export const createInstance = Effect.fnUntraced(function*(
  options: CreateInstanceOptions
): Effect.fn.Return<Instance> {
  const scope = yield* Scope.make("sequential")
  const statusRef = yield* Ref.make<InstanceStatus>("Pending")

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

  return {
    name: options.name,
    scope,
    status: Ref.get(statusRef),
    transition
  }
})

export const dispose = Effect.fnUntraced(function*(instance: Instance): Effect.fn.Return<void> {
  const current = yield* instance.status
  if (current === "Disposed") {
    return
  }
  yield* Scope.close(instance.scope, Exit.void)
})
