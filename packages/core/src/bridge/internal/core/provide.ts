import { Effect, HashMap, Option, Scope } from "effect"
import * as Instance from "../../../engine/Instance.ts"
import * as MountSettings from "../../../engine/MountSettings.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import type * as Registry from "../../../engine/Registry.ts"
import { currentCleanup, eventFilter } from "../utils.ts"
import { providerContexts, realmForContext } from "./realm.ts"
import { type Context, contextIsolate, contextRoot } from "./types.ts"

export type ProvideApiOptions = {
  readonly getContext: () => Context
  readonly declaredServices: Set<string>
  readonly registry: Registry.Registry
  readonly mountSettings: MountSettings.MountSettings
  readonly fiber: Instance.Instance
  readonly getScope: () => Scope.Scope
}

export type ProvideApi = {
  readonly provide: Context["reflect"]["provide"]
  readonly set: Context["set"]
  readonly notify: Context["reflect"]["notify"]
}

export const createProvideApi = (options: ProvideApiOptions): ProvideApi => {
  const { registry, mountSettings, fiber, getScope, getContext } = options

  const publish = (
    name: string,
    realm: Registry.RealmLabel,
    value: unknown,
    filter?: (target: Context, name: string) => boolean
  ) => {
    const ctx = getContext()
    // A blocked loader move can leave the binding outside the provider's requested realm.
    const site = realmForContext(ctx, name) === realm ? ctx : ctx.isolate(name, realm)
    const receiver = Object.create(site, {
      [eventFilter]: {
        value: (target: Context) =>
          filter === undefined ? realmForContext(target, name) === realm : filter(target, name)
      }
    })
    ctx.emit(receiver, "internal/service", name, value)
  }

  return {
    notify(names, filter) {
      if (names.length === 0) return
      const selected = new Map(names.map((name) => [name, realmForContext(getContext(), name)]))
      Effect.runSync(registry.notify((consumer, name, realm) => {
        if (!selected.has(name)) return false
        const target = (consumer as Instance.Instance & { readonly ctx?: Context }).ctx
        if (filter !== undefined) return target !== undefined && filter(target, name)
        return selected.get(name) === realm
      }))
      for (const name of names) {
        const realm = realmForContext(getContext(), name)
        const binding = Effect.runSync(registry.lookupBinding(Plugin.service(name)(), realm))
        publish(name, realm, Option.getOrUndefined(binding)?.value, filter)
      }
    },
    set(name, value) {
      if (getScope().state._tag === "Closed") throw new Error("cannot set property on inactive context")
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
      const scope = getScope()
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
      const owner: Registry.ServiceOwner = {
        id: fiber.id,
        name: fiber.name,
        status: fiber.status,
        scope: fiber.scope,
        isolated: HashMap.has(mountSettings.isolateMap, name),
        ...(check === undefined ? {} : { check })
      }
      providerContexts.set(owner, getContext())
      const generation = Effect.runSync(
        registry.provide(tag, value, realm, owner).pipe(Effect.catchTags({
          ServiceOwnerDraining: (error) =>
            Effect.die(new Error("cannot create effect on inactive context", { cause: error })),
          ServiceAlreadyRegistered: (error) =>
            Effect.die(
              new Error(`service "${name}" has been registered at <${error.ownerName ?? "unknown"}>`, { cause: error })
            )
        }))
      )
      options.declaredServices.add(name)
      // The loader may have moved this generation to a different realm.
      const current = () => {
        const label = registry.realmOfGeneration === undefined
          ? realmForContext(getContext(), name)
          : registry.realmOfGeneration(tag, generation)
        if (label === undefined) return
        const binding = Option.getOrUndefined(Effect.runSync(registry.lookupBinding(tag, label)))
        if (binding?.generation === generation) return { label, value: binding.value }
      }
      const announce = () => {
        const entry = current()
        if (entry !== undefined) publish(name, entry.label, entry.value)
      }
      const stop = Instance.tapStatus(fiber, (from, to) => {
        if (from === "Active" || to === "Active") announce()
      })
      const disposeEffect = Effect.runSync(Effect.cached(Effect.gen(function*() {
        stop()
        const entry = current()
        yield* registry.withdrawAtGeneration(tag, realm, generation)
        if (entry !== undefined && Option.isNone(yield* registry.lookupBinding(tag, entry.label))) {
          publish(name, entry.label, undefined)
        }
      })))
      Effect.runSync(Scope.addFinalizer(scope, disposeEffect))
      if (Effect.runSync(fiber.status) === "Active") announce()
      return () => {
        const cleanup = currentCleanup()
        const closing = Effect.runPromise(disposeEffect)
        if (!cleanup?.dependsOn(registry.changes, generation)) return closing
        // The scope (and outside callers) still join the cached withdrawal.
        void closing.catch(() => undefined)
        return Promise.resolve()
      }
    }
  }
}
