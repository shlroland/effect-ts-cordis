import { Context, Effect, Scope } from "effect"
import type { Instance } from "./lifecycle.ts"

/**
 * Ambient Instance while a Plugin node runs under supervise/load.
 * Optional for native plugins; Cordis facade uses it for childCtx (`extend({ fiber })`).
 */
export const Current: Context.Service<Instance, Instance> = Context.Service(
  "effect-ts-cordis/Instance/Current"
)

export const CurrentCleanup = Context.Reference<Cleanup | undefined>("effect-ts-cordis/Instance/CurrentCleanup", {
  defaultValue: () => undefined
})

// Keep the load separate: Effect.addFinalizer captures the load context, but must inherit the actual
// disposing caller's CurrentCleanup when the resource is released.
export const CurrentLoad = Context.Reference<Cleanup | undefined>("effect-ts-cordis/Instance/CurrentLoad", {
  defaultValue: () => undefined
})

// A provider waits for its consumers' activation scopes to close. Track the
// providers of the committed load, including a binding that has since moved.
const providers = new WeakMap<Scope.Scope, ReadonlyArray<Scope.Scope>>()

export const trackProviders = (consumer: Scope.Scope, active: Scope.Scope, owners: ReadonlyArray<Scope.Scope>) =>
  Effect.suspend(() => {
    if (owners.length === 0) return Effect.void
    providers.set(consumer, owners)
    return Scope.addFinalizer(active, Effect.sync(() => providers.delete(consumer)))
  })

/** An active cleanup and the callers whose teardown is waiting for it. */
export class Cleanup {
  private active = true
  private readonly callers = new Set<{ readonly cleanup: Cleanup }>()

  constructor(private readonly scope: Scope.Scope, caller: Cleanup | undefined) {
    if (caller !== undefined) this.callers.add({ cleanup: caller })
  }

  contains(scope: Scope.Scope): boolean {
    const pending: Array<Cleanup> = [this]
    const visited = new Set<Cleanup>()
    const scopes = new Set<Scope.Scope>()
    while (pending.length > 0) {
      const current = pending.pop()!
      if (!current.active || visited.has(current)) continue
      scopes.add(current.scope)
      visited.add(current)
      for (const caller of current.callers) pending.push(caller.cleanup)
    }
    for (const owner of scopes) {
      if (owner === scope) return true
      if (owner.parent !== undefined) scopes.add(owner.parent)
      for (const provider of providers.get(owner) ?? []) scopes.add(provider)
    }
    return false
  }

  join(caller: Cleanup | undefined, wait: Effect.Effect<void>): Effect.Effect<void> {
    if (caller === undefined) return wait
    const link = { cleanup: caller }
    this.callers.add(link)
    return wait.pipe(Effect.ensuring(Effect.sync(() => this.callers.delete(link))))
  }

  finish() {
    this.active = false
    this.callers.clear()
  }
}
