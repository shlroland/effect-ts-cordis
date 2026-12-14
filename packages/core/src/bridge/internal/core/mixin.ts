import type { CordisDisposable } from "../utils.ts"
import type { AccessorEntry, Context, MixinEntry } from "./types.ts"
import { RESERVED } from "./types.ts"

export type MixinApiOptions = {
  readonly mixinProps: Map<string, MixinEntry>
  readonly accessorProps: Map<string, AccessorEntry>
  readonly isDeclaredService: (name: string) => boolean
  readonly effect: Context["effect"]
}

/** Cordis `ctx.mixin` — project service fields onto ctx via an effect-backed table. */
export const createMixinApi = (options: MixinApiOptions): Context["mixin"] => {
  const { mixinProps, accessorProps, isDeclaredService, effect } = options

  return (
    source: string | object,
    mixins: ReadonlyArray<string> | Readonly<Record<string, string>>
  ): CordisDisposable => {
    const entries: ReadonlyArray<readonly [string, string]> = Array.isArray(mixins)
      ? mixins.map((key) => [key, key] as const)
      : Object.entries(mixins)
    return effect(function*() {
      for (const [serviceKey, ctxKey] of entries) {
        if (accessorProps.has(ctxKey)) {
          throw new Error(`property "${ctxKey}" is already declared as accessor`)
        }
        if (mixinProps.has(ctxKey) || RESERVED.has(ctxKey) || isDeclaredService(ctxKey)) {
          throw new Error(`property "${ctxKey}" is already declared`)
        }
        const injectGate = typeof source === "string"
          ? source
          : ctxKey.includes(".")
          ? ctxKey.slice(ctxKey.lastIndexOf(".") + 1)
          : ctxKey
        mixinProps.set(ctxKey, { source, serviceKey, injectGate })
        yield () => {
          mixinProps.delete(ctxKey)
        }
      }
    })
  }
}
