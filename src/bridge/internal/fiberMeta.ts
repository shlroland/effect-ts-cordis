/**
 * Cordis fiber facade metadata (uid / inertia / sticky error).
 * Shared so lifecycle + control plane avoid circular imports.
 */
import * as Instance from "../../engine/Instance.ts"

const inertiaByFiber = new WeakMap<Instance.Instance, Promise<void> | undefined>()
const stickyErrorByFiber = new WeakMap<Instance.Instance, unknown>()

export const getCordisUid = (fiber: Instance.Instance): number | null => {
  if (!Object.hasOwn(fiber, "uid")) return fiber.id
  const uid: unknown = Reflect.get(fiber, "uid")
  return typeof uid === "number" ? uid : null
}

export const setCordisUid = (fiber: Instance.Instance, uid: number | null): void => {
  Object.defineProperty(fiber, "uid", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: uid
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
