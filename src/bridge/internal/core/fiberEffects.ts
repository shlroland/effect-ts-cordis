import type * as Instance from "../../../engine/Instance.ts"
import { type EffectMeta, symbols } from "../service.ts"
import type { CordisDisposable } from "../utils.ts"

/** Top-level effect wrappers living on one Instance (Cordis fiber._disposables). */
const fiberEffectRoots = new WeakMap<Instance.Instance, Array<CordisDisposable>>()

export const ensureFiberGetEffects = (fiber: Instance.Instance): Array<CordisDisposable> => {
  let roots = fiberEffectRoots.get(fiber)
  if (roots === undefined) {
    roots = []
    fiberEffectRoots.set(fiber, roots)
    Object.defineProperty(fiber, "getEffects", {
      configurable: true,
      value(): Array<EffectMeta> {
        const list = fiberEffectRoots.get(fiber) ?? []
        return list
          .map((dispose) => (dispose as any)[symbols.effect] as EffectMeta | undefined)
          .filter((meta): meta is EffectMeta => meta !== undefined)
      }
    })
  }
  return roots
}
