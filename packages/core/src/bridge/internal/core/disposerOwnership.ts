import type * as Instance from "../../../engine/Instance.ts"
import type { CordisDisposable } from "../utils.ts"

const owned = new WeakMap<Instance.Instance, Set<CordisDisposable>>()

const bucket = (fiber: Instance.Instance): Set<CordisDisposable> => {
  const existing = owned.get(fiber)
  if (existing !== undefined) return existing
  const created = new Set<CordisDisposable>()
  owned.set(fiber, created)
  return created
}

/** The fiber that created `dispose` runs it on unload until this returns true. */
export const ownDisposer = (fiber: Instance.Instance, dispose: CordisDisposable): void => {
  bucket(fiber).add(dispose)
}

export const ownsDisposer = (fiber: Instance.Instance, dispose: CordisDisposable): boolean =>
  owned.get(fiber)?.has(dispose) === true

/**
 * Drop `dispose` from this fiber. Returns false when another fiber owns it.
 * The function itself still runs when a later owner calls it.
 */
export const detachDisposer = (fiber: Instance.Instance, dispose: CordisDisposable): boolean =>
  bucket(fiber).delete(dispose)
