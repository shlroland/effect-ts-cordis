import { Effect, HashMap, Option } from "effect"
import * as MountSettings from "../../../engine/MountSettings.ts"
import * as Plugin from "../../../engine/Plugin.ts"
import * as Registry from "../../../engine/Registry.ts"
import type { Context } from "./types.ts"
import { contextIsolate, contextRoot } from "./types.ts"

export const entryRealm = (ctx: Context, name: string): symbol | undefined => {
  const symbol = ctx[contextIsolate][name]
  return symbol === ctx[contextRoot][contextIsolate][name] ? undefined : symbol
}

export const realmForContext = (ctx: Context, name: string): Registry.RealmLabel =>
  entryRealm(ctx, name) ?? MountSettings.realmFor(ctx.mountSettings, name)

export const loaderMountSettings = (
  base: MountSettings.MountSettings,
  getContext: () => Context
): MountSettings.MountSettings => ({
  get isolateMap() {
    const ctx = getContext()
    let map = base.isolateMap
    const realms = ctx[contextIsolate]
    for (const name in realms) {
      const symbol = entryRealm(ctx, name)
      if (symbol !== undefined) map = HashMap.set(map, name, symbol)
    }
    return map
  },
  get interceptMap() {
    return base.interceptMap
  }
})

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
  return new Proxy<Record<symbol, unknown>>(Object.create(null), {
    get(_target, symbol) {
      if (typeof symbol !== "symbol") return undefined
      const name = defaultName(symbol)
      const realm = name === undefined ? symbol : Registry.DefaultRealm
      const tag = name === undefined ? undefined : Plugin.service(name)()
      const entry = tag === undefined
        ? Effect.runSync(registry.bindingInRealm(realm))
        : Effect.runSync(
          Effect.map(registry.lookupBinding(tag, realm), Option.map((binding) => ({ ...binding, key: tag.key })))
        )
      if (Option.isNone(entry)) return undefined
      const binding = entry.value
      const fiber = [...runtimes.values()].flatMap((runtime) => [...runtime.fibers])
        .find((fiber) => fiber.id === binding.owner?.id) ?? getRoot().fiber
      const impl = { ctx: fiber.ctx, isolate: symbol }
      const serviceName = name ?? binding.key
      origins.set(impl, { key: binding.key, name: serviceName, realm, generation: binding.generation })
      return impl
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
