import { Effect, HashMap, Scope } from "effect"
import * as Instance from "../../../engine/Instance.ts"
import * as MountSettings from "../../../engine/MountSettings.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
import { type Context, contextIsolate, contextRoot } from "./types.ts"

export type ProvideApiOptions = {
  readonly getContext: () => Context
  readonly registry: Registry.Registry
  readonly mountSettings: MountSettings.MountSettings
  readonly fiber: Instance.Instance
  readonly activeScope?: Scope.Scope | undefined
}

export type ProvideApi = {
  readonly provide: Context["reflect"]["provide"]
  readonly set: Context["set"]
}

export const createProvideApi = (options: ProvideApiOptions): ProvideApi => {
  const { registry, mountSettings, fiber, activeScope } = options
  const scope = activeScope ?? fiber.scope

  return {
    set(name, value) {
      if (scope.state._tag === "Closed") throw new Error("cannot set property on inactive context")
      const tag = Plugin.service(name)()
      const realm = MountSettings.realmFor(mountSettings, name)
      Effect.runSync(
        registry.set(tag, realm, fiber.id, value).pipe(
          Effect.catchTags({
            ServiceNotFound: () => Effect.die(new Error(`cannot set property "${name}" without provide`)),
            ServiceOwnerMismatch: () => Effect.die(new Error(`cannot set property "${name}" in multiple fibers`))
          })
        )
      )
    },
    provide(name, value, check) {
      if (
        scope.state._tag === "Closed" || Instance.isDisposeRequested(fiber) ||
        Effect.runSync(fiber.status) === "Unloading"
      ) {
        throw new Error("cannot create effect on inactive context")
      }
      const tag = Plugin.service(name)()
      const realm = MountSettings.realmFor(mountSettings, name)
      const defaults = options.getContext()[contextRoot][contextIsolate]
      defaults[name] ??= Symbol(name)
      const generation = Effect.runSync(
        registry.provide(tag, value, realm, {
          id: fiber.id,
          name: fiber.name,
          status: fiber.status,
          isolated: HashMap.has(mountSettings.isolateMap, name),
          ...(check === undefined ? {} : { check })
        }).pipe(Effect.catchTags({
          ServiceOwnerDraining: (error) =>
            Effect.die(new Error("cannot create effect on inactive context", { cause: error })),
          ServiceAlreadyRegistered: (error) =>
            Effect.die(
              new Error(`service "${name}" has been registered at <${error.ownerName ?? "unknown"}>`, { cause: error })
            )
        }))
      )
      const disposeEffect = Effect.runSync(Effect.cached(registry.withdrawAtGeneration(tag, realm, generation)))

      Effect.runSync(Scope.addFinalizer(scope, disposeEffect))
      return () => Effect.runPromise(disposeEffect)
    }
  }
}
