import { Effect, Exit, Option, type Scope } from "effect"
import type * as Instance from "../../../engine/Instance.ts"
import * as MountSettings from "../../../engine/MountSettings.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import { DefaultRealm } from "../../../engine/Registry.ts"
import { createShadowContext, locateFiberCtx, shadowOf, unwrapShadow } from "../contextShadow.ts"
import { asCordisFiber, type CordisFiber, resolveCordisConfig } from "../fiberControl.ts"
import { interceptLayer, symbols } from "../service.ts"
import { getTraceable, withCheckContext } from "../traceable.ts"
import { createAccessorApi } from "./accessor.ts"
import { createEffectApi, registrationScope } from "./effect.ts"
import { createEventsBridge } from "./eventsBridge.ts"
import { type Logger as FacadeLogger, loggerFor, replaceLogger } from "./logger.ts"
import { createMixinApi } from "./mixin.ts"
import { createComponentRegistry } from "./plugin.ts"
import { createProvideApi } from "./provide.ts"
import { createContextProxy } from "./proxy.ts"
import { createRealmStore, loaderMountSettings, overrideRealms, realmForContext } from "./realm.ts"
import {
  type AccessorEntry,
  type AssembleOptions,
  type Context,
  contextIntercept,
  contextIsolate,
  contextRoot,
  type ExtendMeta,
  type IsolateRecord,
  type MixinEntry
} from "./types.ts"

/**
 * Build a Cordis-shaped Context over an existing L1 runtime (S6.R0).
 * Does not create Registry / Events / root — use {@link from} or {@link make}.
 */
export const assemble = (options: AssembleOptions): Context => {
  const { fiber, registry, events, logger, mountSettings, runtimeScope, activeScope, parentContext } = options
  const runtimes = options.runtimes ?? new Map()
  const mixinProps = options.mixinProps ?? new Map<string, MixinEntry>()
  const accessorProps = options.accessorProps ?? new Map<string, AccessorEntry>()
  const declaredServices = options.declaredServices ?? new Set<string>()
  // Assigned after Proxy creation; class plugins receive the Proxy as `ctx`.
  let ctx: Context

  const reassemble = (
    next: {
      readonly fiber?: typeof fiber
      readonly activeScope?: Scope.Scope | undefined
      readonly mountSettings?: typeof mountSettings
      readonly parentContext: Context
      readonly isolateRecord?: IsolateRecord
    }
  ): Context => {
    const nextFiber = next.fiber ?? fiber
    const definition = shadowOf(next.parentContext)
    const derived = assemble({
      fiber: nextFiber,
      registry,
      events,
      mountSettings: next.mountSettings ?? mountSettings,
      logger,
      runtimeScope: next.fiber === undefined ? runtimeScope : nextFiber.scope,
      activeScope: next.activeScope ?? (nextFiber.id === fiber.id ? activeScope : undefined),
      parentContext: unwrapShadow(next.parentContext),
      mixinProps,
      accessorProps,
      declaredServices,
      ...(next.isolateRecord !== undefined ? { isolateRecord: next.isolateRecord } : {}),
      runtimes
    })
    return definition === undefined ? derived : createShadowContext(derived, definition)
  }

  const resolvedSettings = loaderMountSettings(mountSettings, () => ctx)
  // A handle captured before first activation follows the current load.
  // A context created by a load always keeps its original (possibly closed) scope.
  const getScope = () => registrationScope(fiber as CordisFiber, activeScope)
  const provideApi = createProvideApi({
    registry,
    mountSettings: resolvedSettings,
    getContext: () => ctx,
    declaredServices,
    fiber,
    getScope
  })

  const scopedEffect = createEffectApi({ fiber, getScope })

  const effect: Context["effect"] = (execute) => scopedEffect(() => execute())
  // Accessors and mixins are shared by every realm, including ones with native providers.
  const isDeclaredService = (name: string) => {
    if (declaredServices.has(name)) return true
    const tag = Plugin.service(name)()
    return registry.hasBindingInAnyRealm?.(tag) ??
      Option.isSome(Effect.runSync(registry.lookupBinding(tag, realmForContext(ctx, name))))
  }
  const mixin = createMixinApi({ mixinProps, accessorProps, isDeclaredService, effect })
  const accessor = createAccessorApi({ accessorProps, mixinProps, isDeclaredService, effect })
  const provide = (name: string, value?: unknown, check?: () => boolean) => {
    if (accessorProps.has(name)) {
      throw new Error(`property "${name}" is already declared as accessor`)
    }
    if (mixinProps.has(name)) {
      throw new Error(`property "${name}" is already declared as mixin`)
    }
    return provideApi.provide(name, value, check)
  }

  const eventsApi = createEventsBridge(events, scopedEffect)

  const components = createComponentRegistry({
    fiber,
    registry,
    events,
    getCtx: () => ctx,
    runtimes
  })

  function get(this: Context, name: string): unknown {
    const site = locateFiberCtx(this)
    const tag = Plugin.service(name)()
    const realm = realmForContext(site, name)
    const owner = Effect.runSync(registry.ownerOf(tag, realm))
    const strict = Option.isNone(owner) || owner.value.id !== fiber.id
    const exit = Effect.runSync(Effect.exit(registry.get(tag, realm, { strict }).pipe(withCheckContext(() => this))))
    return Exit.isSuccess(exit) ? getTraceable(this, exit.value) : undefined
  }

  function hasProvided(this: Context, name: string): boolean {
    if (mixinProps.has(name) || accessorProps.has(name)) {
      return true
    }
    const site = locateFiberCtx(this)
    const tag = Plugin.service(name)()
    const realm = realmForContext(site, name)
    return Exit.isSuccess(Effect.runSync(Effect.exit(registry.get(tag, realm))))
  }

  const property = (name: string | symbol) => {
    if (typeof name !== "string") return undefined
    const hooks = accessorProps.get(name)
    if (hooks !== undefined) return { type: "accessor", ...hooks }
    if (mixinProps.has(name)) return { type: "accessor" }
    if (declaredServices.has(name) || hasProvided.call(ctx, name)) return { type: "service" }
  }
  const reflectProps: Context["reflect"]["props"] = new Proxy(Object.create(null), {
    get: (_target, name) => property(name),
    has: (_target, name) => property(name) !== undefined,
    ownKeys() {
      const names = new Set([...declaredServices, ...accessorProps.keys(), ...mixinProps.keys()])
      for (const { key, realm } of registry.bindingKeys?.() ?? []) {
        if (realmForContext(ctx, key) === realm) names.add(key)
      }
      return [...names]
    },
    getOwnPropertyDescriptor(_target, name) {
      const value = property(name)
      if (value !== undefined) return { value, enumerable: true, configurable: true }
    }
  })

  const self = {
    get [contextRoot]() {
      return parentContext?.[contextRoot] ?? ctx
    },
    [contextIsolate]: options.isolateRecord ?? parentContext?.[contextIsolate] ?? Object.create(null),
    [contextIntercept]: parentContext?.[contextIntercept] ?? Object.create(null),
    baseUrl: parentContext?.baseUrl,
    get logger() {
      return loggerFor(parentContext?.[contextRoot] ?? ctx, logger)
    },
    set logger(source: FacadeLogger) {
      replaceLogger(parentContext?.[contextRoot] ?? ctx, source)
    },
    fiber: asCordisFiber(fiber, registry).instance,
    get registry() {
      const context = unwrapShadow(this)
      return context === ctx ? components : {
        ...components,
        get size() {
          return components.size
        },
        plugin: components.plugin.bind(context)
      }
    },
    reflect: {
      provide,
      props: reflectProps,
      store: parentContext?.reflect.store ?? createRealmStore(registry, () => ctx[contextRoot], components),
      notify: provideApi.notify
    },
    serviceRegistry: registry,
    mountSettings,
    provide,
    set: provideApi.set,
    activeScope,
    hasProvided,
    // `this` may be a shadow Context (Object.create(useSite)); do not close over assemble `ctx`.
    extend(this: Context, meta: ExtendMeta = {}) {
      const nextFiber = meta.fiber as Instance.Instance | undefined
      const nextSettings = meta.mountSettings as MountSettings.MountSettings | undefined
      const metaShadow = meta[symbols.shadow] as Context | undefined
      const keys = Reflect.ownKeys(meta)
      const bagKeys = keys.filter(
        (key) =>
          key !== contextIsolate && key !== "fiber" && key !== "mountSettings" && key !== "activeScope" &&
          key !== symbols.shadow
      )

      // A loader table changes both reads and the write closures on this context.
      const table = Reflect.getOwnPropertyDescriptor(meta, contextIsolate)
      let useBase: Context =
        nextFiber !== undefined || nextSettings !== undefined || meta.activeScope !== undefined || table !== undefined
          ? reassemble({
            parentContext: unwrapShadow(this),
            ...(nextFiber !== undefined ? { fiber: nextFiber } : {}),
            activeScope: meta.activeScope,
            ...(nextSettings !== undefined
              ? { mountSettings: nextSettings, isolateRecord: overrideRealms(unwrapShadow(this), nextSettings) }
              : {})
          })
          : unwrapShadow(this)

      if (table !== undefined) Object.defineProperty(useBase, contextIsolate, table)
      if (keys.length === 0 || bagKeys.length > 0) {
        const withBag = Object.create(useBase) as Context
        for (const key of bagKeys) {
          const desc = Reflect.getOwnPropertyDescriptor(meta, key)
          if (desc !== undefined) {
            Object.defineProperty(withBag, key, desc)
          }
        }
        useBase = withBag
      }

      // Cordis: preserve / install shadow def-site on the use-site wrapper.
      const defSite = metaShadow ?? shadowOf(this)
      if (defSite !== undefined) {
        return createShadowContext(useBase, defSite)
      }
      return useBase
    },
    isolate(this: Context, name: string, label?: string | symbol): Context {
      const realm = label ?? Symbol(name)
      // A named realm lives in MountSettings. An own entry still masks inherited
      // loader symbols and marks the injection boundary for this service.
      const realms = Object.create(this[contextIsolate], {
        [name]: {
          value: typeof realm === "symbol" ? realm : undefined,
          enumerable: true,
          writable: true,
          configurable: true
        }
      }) as IsolateRecord
      return reassemble({
        parentContext: this,
        mountSettings: MountSettings.isolate(
          this.mountSettings,
          name,
          realm === this[contextRoot][contextIsolate][name] ? DefaultRealm : realm
        ),
        isolateRecord: realms
      })
    },
    intercept(this: Context, name: string, config: MountSettings.InterceptFragment): Context {
      const settings = MountSettings.intercept(this.mountSettings, name, config)
      const derived = reassemble({ parentContext: this, mountSettings: settings })
      Reflect.set(unwrapShadow(derived), contextIntercept, interceptLayer(this, name, settings))
      return derived
    },
    mixin,
    accessor,
    effect,
    plugin: components.plugin,
    use: components.plugin,
    inject(this: Context, inject, apply) {
      return components.plugin.call(this, { inject, apply, name: apply.name || "inject" })
    },
    get,
    ...eventsApi
  } satisfies Context

  ctx = createContextProxy({
    self,
    registry,
    mixinProps,
    accessorProps,
    parentContext,
    getCtx: () => ctx
  })
  if (!("ctx" in fiber)) Reflect.set(fiber, "ctx", ctx)
  if (parentContext === undefined) {
    ctx.on(
      "internal/config",
      // Only resolve config for components in this context tree.
      (fiber: CordisFiber, next: () => unknown) =>
        fiber.parent[contextRoot] === ctx ? resolveCordisConfig(fiber.runtime?.Config, next()) : next()
    )
  }
  return ctx
}
