import type { CordisDisposable } from "../utils.ts"
import type { AccessorEntry, Context, MixinEntry } from "./types.ts"
import { RESERVED } from "./types.ts"

export type AccessorApiOptions = {
  readonly accessorProps: Map<string, AccessorEntry>
  readonly mixinProps: Map<string, MixinEntry>
  readonly declaredServices: Set<string>
  readonly effect: Context["effect"]
}

/** Cordis `ctx.accessor` — effect-scoped computed property. */
export const createAccessorApi = (options: AccessorApiOptions): Context["accessor"] => {
  const { accessorProps, mixinProps, declaredServices, effect } = options

  return (name, hooks): CordisDisposable =>
    effect(() => {
      if (RESERVED.has(name) || mixinProps.has(name) || accessorProps.has(name) || declaredServices.has(name)) {
        const type = accessorProps.has(name)
          ? "accessor"
          : mixinProps.has(name)
          ? "mixin"
          : declaredServices.has(name)
          ? "service"
          : "reserved"
        throw new Error(`property "${name}" is already declared as ${type}`)
      }
      accessorProps.set(name, hooks)
      return () => {
        accessorProps.delete(name)
      }
    })
}
