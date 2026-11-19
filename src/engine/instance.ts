import { Effect, Exit, Ref, Scope } from "effect"

export type InstanceStatus = "active" | "disposed"

export interface CreateInstanceOptions {
  readonly name: string
}

export interface Instance {
  readonly name: string
  readonly scope: Scope.Closeable
  readonly status: Ref.Ref<InstanceStatus>
}

export const createInstance = Effect.fnUntraced(function*(
  options: CreateInstanceOptions
): Effect.fn.Return<Instance> {
  const scope = yield* Scope.make("sequential")
  const status = yield* Ref.make<InstanceStatus>("active")

  yield* Scope.addFinalizer(scope, Ref.set(status, "disposed"))

  return {
    name: options.name,
    scope,
    status
  }
})

export const dispose = Effect.fnUntraced(function*(instance: Instance): Effect.fn.Return<void> {
  const current = yield* Ref.get(instance.status)
  if (current === "disposed") {
    return
  }
  yield* Scope.close(instance.scope, Exit.void)
})
