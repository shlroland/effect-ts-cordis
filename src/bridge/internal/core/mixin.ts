import type { CordisDisposable } from "../utils.ts"
import type { Context, MixinEntry } from "./types.ts"
import { RESERVED } from "./types.ts"

export type MixinApiOptions = {
  readonly mixinProps: Map<string, MixinEntry>
  readonly effect: Context["effect"]
}

/** Cordis `ctx.mixin` — project service fields onto ctx via an effect-backed table. */
export const createMixinApi = (options: MixinApiOptions): Context["mixin"] => {
  const { mixinProps, effect } = options

  return (
    source: string | object,
    mixins: ReadonlyArray<string> | Readonly<Record<string, string>>
  ): CordisDisposable => {
    const entries: ReadonlyArray<readonly [string, string]> = Array.isArray(mixins)
      ? mixins.map((key) => [key, key] as const)
      : Object.entries(mixins)
    const label = typeof source === "string"
      ? `ctx.mixin(${JSON.stringify(source)})`
      : "ctx.mixin([object])"
    return effect(function*() {
      for (const [serviceKey, ctxKey] of entries) {
        if (mixinProps.has(ctxKey) || RESERVED.has(ctxKey)) {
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
    }, label)
  }
}
