/**
 * Cordis fiber facade metadata (uid / inertia / sticky error).
 * Shared so lifecycle + control plane avoid circular imports.
 */
import * as Instance from "../../engine/Instance.ts"

const uidByFiber = new WeakMap<Instance.Instance, number | null>()
const inertiaByFiber = new WeakMap<Instance.Instance, Promise<void> | undefined>()
const stickyErrorByFiber = new WeakMap<Instance.Instance, unknown>()

export const getCordisUid = (fiber: Instance.Instance): number | null => {
  if (uidByFiber.has(fiber)) {
    return uidByFiber.get(fiber)!
  }
  return fiber.id as unknown as number
}

export const setCordisUid = (fiber: Instance.Instance, uid: number | null): void => {
  uidByFiber.set(fiber, uid)
  Object.defineProperty(fiber, "uid", {
    configurable: true,
    enumerable: true,
    get: () => uidByFiber.get(fiber) ?? null,
    set: (value: number | null) => {
      uidByFiber.set(fiber, value)
    }
  })
}

export const setFiberInertia = (
  fiber: Instance.Instance,
  inertia: Promise<void> | undefined
): void => {
  inertiaByFiber.set(fiber, inertia)
}

export const getFiberInertia = (
  fiber: Instance.Instance
): Promise<void> | undefined => inertiaByFiber.get(fiber)

export const setStickyError = (fiber: Instance.Instance, error: unknown): void => {
  stickyErrorByFiber.set(fiber, error)
  Instance.setHoldRetry(fiber, true)
}

export const clearStickyError = (fiber: Instance.Instance): void => {
  stickyErrorByFiber.delete(fiber)
  Instance.setHoldRetry(fiber, false)
}

export const getStickyError = (fiber: Instance.Instance): unknown => stickyErrorByFiber.get(fiber)

export const hasStickyError = (fiber: Instance.Instance): boolean => stickyErrorByFiber.has(fiber)
