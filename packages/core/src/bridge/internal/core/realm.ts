import { Effect, HashMap, Option } from "effect"
import type * as Instance from "../../../engine/Instance.ts"
import * as MountSettings from "../../../engine/MountSettings.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import * as Registry from "../../../engine/Registry.ts"
import { getFiberInjectMeta, isFiberAncestor } from "../fiberInject.ts"
import type { Context, IsolateRecord } from "./types.ts"
import { contextIsolate, contextRoot } from "./types.ts"

export const entryRealm = (ctx: Context, name: string): symbol | undefined => {
  const defaults = ctx[contextRoot][contextIsolate]
  const table = ctx[contextIsolate]
  const symbol = table[name]
  if (symbol === undefined || symbol !== defaults[name]) return symbol
  // An explicit return to the root symbol overrides a private MountSettings realm.
  for (let layer: object | null = table; layer !== null && layer !== defaults; layer = Object.getPrototypeOf(layer)) {
    if (Object.hasOwn(layer, name)) return Registry.DefaultRealm
  }
  return undefined
}

export const realmForContext = (ctx: Context, name: string): Registry.RealmLabel =>
  entryRealm(ctx, name) ?? MountSettings.realmFor(ctx.mountSettings, name)

const contextOf = (fiber: Instance.Instance): Context | undefined =>
  (fiber as Instance.Instance & { readonly ctx?: Context }).ctx

/**
 * Cordis `locate`: walk fibers from the def site. An isolate table that owns
 * `name` between the access site and a fiber blocks inherited inject.
 * The root fiber admits only when the access starts there.
 */
export const admittingFiber = (start: Context, name: string): Instance.Instance | undefined => {
  const origin = getFiberInjectMeta(start.fiber)
  if (origin === undefined || origin.isRoot) return start.fiber

  const realm = realmForContext(start, name)
  const owner = Option.getOrUndefined(Effect.runSync(start.serviceRegistry.ownerOf(Plugin.service(name)(), realm)))
  let table: object | null = start[contextIsolate]
  let current: Instance.Instance | undefined = start.fiber
  while (current !== undefined) {
    // A fiber that provides `name` in this realm sees it before any isolate boundary.
    if (owner?.id === current.id) return current
    const fiberTable = contextOf(current)?.[contextIsolate]
    while (table !== null && table !== fiberTable) {
      if (Object.hasOwn(table, name)) return undefined
      table = Object.getPrototypeOf(table)
    }
    const meta = getFiberInjectMeta(current)
    if (meta === undefined || meta.isRoot) {
      return owner !== undefined && isFiberAncestor(start.fiber, owner.id) ? start.fiber : undefined
    }
    if (Object.hasOwn(meta.inject, name)) return current
    current = meta.parent
  }
  return undefined
}

const isolateNames = (ctx: Context) => {
  const defaults = ctx[contextRoot][contextIsolate]
  const names = new Set<string>()
  let layer: object | null = ctx[contextIsolate]
  while (layer !== null && layer !== defaults && layer !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(layer)) names.add(name)
    layer = Object.getPrototypeOf(layer)
  }
  return names
}

/** A changed realm must shadow loader symbols and stop inherited inject at the same boundary. */
export const overrideRealms = (parent: Context, settings: MountSettings.MountSettings): IsolateRecord => {
  const inherited = parent[contextIsolate]
  const names = new Set([...HashMap.keys(parent.mountSettings.isolateMap), ...HashMap.keys(settings.isolateMap)])
  for (const name of isolateNames(parent)) {
    if (entryRealm(parent, name) !== undefined) names.add(name)
  }
  const next = Object.create(inherited) as IsolateRecord
  for (const name of names) {
    const realm = MountSettings.realmFor(settings, name)
    if (realm === realmForContext(parent, name)) continue
    Object.defineProperty(next, name, {
      value: typeof realm === "symbol" && realm !== Registry.DefaultRealm ? realm : undefined,
      enumerable: true,
      configurable: true,
      writable: true
    })
  }
  return next
}

export const loaderMountSettings = (
  base: MountSettings.MountSettings,
  getContext: () => Context
): MountSettings.MountSettings => ({
  get isolateMap() {
    const ctx = getContext()
    let map = base.isolateMap
    for (const name of isolateNames(ctx)) {
      const symbol = entryRealm(ctx, name)
      if (symbol !== undefined) map = HashMap.set(map, name, symbol)
    }
    return map
  },
  get interceptMap() {
    return base.interceptMap
  }
})

// One instance can provide the same service through several isolated contexts.
export const providerContexts = new WeakMap<Registry.ServiceOwner, Context>()

export const createRealmStore = (
  registry: Registry.Registry,
  getRoot: () => Context,
  runtimes: Context["registry"]
) => {
  const origins = new WeakMap<
    object,
    { readonly key: string; readonly name: string; readonly realm: Registry.RealmLabel; readonly generation: number }
  >()
  const defaultName = (symbol: symbol) => {
    const defaults = getRoot()[contextIsolate]
    return Object.keys(defaults).find((name) => defaults[name] === symbol)
  }
  const resolve = (symbol: symbol) => {
    const name = defaultName(symbol)
    if (name !== undefined) return { name, realm: Registry.DefaultRealm }
    for (const { key, realm, token } of registry.bindingKeys?.() ?? []) {
      if (token === symbol && realm !== Registry.DefaultRealm) return { name: key, realm }
    }
    return { name: undefined, realm: symbol }
  }
  const read = (symbol: string | symbol) => {
    if (typeof symbol !== "symbol") return undefined
    const { name, realm } = resolve(symbol)
    const tag = name === undefined ? undefined : Plugin.service(name)()
    const entry = tag === undefined
      ? Effect.runSync(registry.bindingInRealm(realm))
      : Effect.runSync(
        Effect.map(registry.lookupBinding(tag, realm), Option.map((binding) => ({ ...binding, key: tag.key })))
      )
    if (Option.isNone(entry)) return undefined
    const binding = entry.value
    const owner = binding.owner
    const ctx = owner === undefined ?
      getRoot() :
      providerContexts.get(owner) ?? [...runtimes.values()].flatMap((runtime) => [...runtime.fibers])
        .find((fiber) => fiber.id === owner.id)?.ctx ??
        getRoot()
    const serviceName = name ?? binding.key
    const impl = { ctx, isolate: symbol, name: serviceName, value: binding.value }
    origins.set(impl, { key: binding.key, name: serviceName, realm, generation: binding.generation })
    return impl
  }
  return new Proxy<Context["reflect"]["store"]>(Object.create(null), {
    get: (_target, symbol) => read(symbol),
    has: (_target, symbol) => read(symbol) !== undefined,
    ownKeys() {
      const defaults = getRoot()[contextIsolate]
      const keys = new Set<symbol>()
      for (const { key, realm, token } of registry.bindingKeys?.() ?? []) {
        keys.add(realm === Registry.DefaultRealm ? (defaults[key] ??= Symbol(key)) : token)
      }
      return [...keys]
    },
    getOwnPropertyDescriptor(_target, symbol) {
      const value = read(symbol)
      if (value !== undefined) return { value, enumerable: true, configurable: true, writable: true }
    },
    set(_target, symbol, impl: unknown) {
      if (typeof symbol !== "symbol" || typeof impl !== "object" || impl === null) return false
      const entry = origins.get(impl)
      if (entry === undefined) return false
      const realm = defaultName(symbol) === entry.name ? Registry.DefaultRealm : symbol
      Effect.runSync(registry.moveBinding(entry.key, entry.realm, realm, entry.generation))
      return true
    },
    // The Loader removes the source after assigning the destination. Registry moves the slot atomically on assignment.
    deleteProperty: () => true
  })
}
