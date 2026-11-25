import { Cause, Effect, Exit, HashMap, Scope } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import type * as Instance from "../../../engine/Instance.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import * as Registry from "../../../engine/Registry.ts"
import { clearProvider, recordProvider } from "../fiberInject.ts"
import type { Context } from "./types.ts"

export type ProvideApiOptions = {
  readonly registry: Registry.Registry
  readonly engineContext: EngineContext.EngineContext
  readonly services: Map<string, unknown>
  readonly tags: Map<string, Plugin.PluginService<any>>
  readonly getFiber: () => Instance.Instance
}

export type ProvideApi = {
  readonly provide: Context["provide"]
  readonly set: Context["set"]
  readonly runWithProvideScope: Context["runWithProvideScope"]
  readonly getProvideScope: () => Scope.Scope | undefined
}

const alreadyRegisteredMessage = (name: string, error: unknown): string | undefined => {
  if (error instanceof Registry.ServiceAlreadyRegistered) {
    return `service "${name}" has been registered at <${error.ownerName ?? "unknown"}>`
  }
  if (
    typeof error === "object"
    && error !== null
    && "_tag" in error
    && (error as { readonly _tag: string })._tag === "ServiceAlreadyRegistered"
  ) {
    const owner = (error as { readonly ownerName?: string }).ownerName ?? "unknown"
    return `service "${name}" has been registered at <${owner}>`
  }
  return undefined
}

/** Cordis `provide` / `set` / `runWithProvideScope` — bag + Registry, optional activeScope. */
export const createProvideApi = (options: ProvideApiOptions): ProvideApi => {
  const { registry, engineContext, services, tags, getFiber } = options
  let provideScope: Scope.Scope | undefined

  const resolveTag = (name: string): Plugin.PluginService<any> => {
    let tag = tags.get(name)
    if (!tag) {
      tag = Plugin.service(name)
      tags.set(name, tag)
    }
    return tag
  }

  return {
    getProvideScope: () => provideScope,
    runWithProvideScope<A>(scope: Scope.Scope, fn: () => A): A {
      const prev = provideScope
      provideScope = scope
      try {
        return fn()
      } finally {
        provideScope = prev
      }
    },
    set(name, value) {
      const tag = resolveTag(name)
      const realm = EngineContext.realmFor(engineContext, name)
      const existing = Effect.runSync(Effect.exit(registry.get(tag, realm)))
      if (!services.has(name) && !Exit.isSuccess(existing)) {
        throw new Error(`cannot set property "${name}" without provide`)
      }
      // Cordis updates Impl.value in place; we replace the Registry binding.
      if (Exit.isSuccess(existing)) {
        clearProvider(realm, name)
        Effect.runSync(registry.unregister(tag, realm))
      }
      const fiber = getFiber()
      services.set(name, value)
      Effect.runSync(
        registry.provide(tag, value, realm, {
          id: fiber.id,
          name: fiber.name,
          status: fiber.status
        })
      )
      recordProvider(
        realm,
        name,
        fiber,
        HashMap.has(engineContext.isolateMap, name)
      )
    },
    provide(name, value) {
      services.set(name, value)

      // Same Registry identity as Plugin.service(name) (S6.R1) — not a bridge-only key.
      const tag = resolveTag(name)
      const realm = EngineContext.realmFor(engineContext, name)
      const fiber = getFiber()
      const exit = Effect.runSync(
        Effect.exit(
          registry.provide(tag, value, realm, {
            id: fiber.id,
            name: fiber.name,
            status: fiber.status
          })
        )
      )
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        const message = alreadyRegisteredMessage(name, err)
        if (message !== undefined) {
          throw new Error(message, { cause: err instanceof Error ? err : undefined })
        }
        throw err
      }
      const generation = Exit.match(exit, {
        onFailure: () => 1,
        onSuccess: (value) => value
      })
      recordProvider(
        realm,
        name,
        fiber,
        HashMap.has(engineContext.isolateMap, name)
      )

      let disposed = false
      // Async-capable: withdraw may await dependents (cannot runSync in Scope close).
      const disposeEffect = Effect.suspend(() => {
        if (disposed) {
          return Effect.void
        }
        disposed = true
        services.delete(name)
        clearProvider(realm, name)
        return registry.withdrawAtGeneration(tag, realm, generation)
      })

      // Only hook plugin activeScope here. Root-scoped Service attaches to fiber.scope itself —
      // bare provide must not finalizer-unregister on root dispose (dependents would deadlock).
      if (provideScope !== undefined) {
        Effect.runSync(Scope.addFinalizer(provideScope, disposeEffect))
      }

      // May await L-Unload dependents — return thenable like Cordis dispose.
      return () => Effect.runPromise(disposeEffect)
    }
  }
}
