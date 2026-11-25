import { Effect, HashMap, Scope } from "effect"
import * as EngineContext from "../../../engine/EngineContext.ts"
import type * as Instance from "../../../engine/Instance.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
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
  readonly runWithProvideScope: Context["runWithProvideScope"]
  readonly getProvideScope: () => Scope.Scope | undefined
}

/** Cordis `provide` / `runWithProvideScope` — bag + Registry, optional activeScope. */
export const createProvideApi = (options: ProvideApiOptions): ProvideApi => {
  const { registry, engineContext, services, tags, getFiber } = options
  let provideScope: Scope.Scope | undefined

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
    provide(name, value) {
      services.set(name, value)

      // Same Registry identity as Plugin.service(name) (S6.R1) — not a bridge-only key.
      let tag = tags.get(name)
      if (!tag) {
        tag = Plugin.service(name)
        tags.set(name, tag)
      }
      const realm = EngineContext.realmFor(engineContext, name)
      const fiber = getFiber()
      Effect.runSync(
        registry.provide(tag, value, realm, {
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

      let disposed = false
      // Async-capable: Registry.unregister may await dependents (cannot runSync in Scope close).
      const disposeEffect = Effect.suspend(() => {
        if (disposed) {
          return Effect.void
        }
        disposed = true
        services.delete(name)
        clearProvider(realm, name)
        return registry.unregister(tag!, realm)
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
