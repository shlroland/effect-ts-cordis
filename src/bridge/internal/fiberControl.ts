/**
 * Cordis Fiber control-plane surface on Instance (S6.H1).
 * `state` / `inertia` / `await` / `update` / `restart` — config reload grows here.
 */
import { Effect } from "effect"
import type * as Instance from "../../engine/Instance.ts"
import { FiberState, fromInstanceStatus } from "../FiberState.ts"
import { clearStickyError, getCordisUid, getFiberInertia, getStickyError, hasStickyError } from "./fiberMeta.ts"
import { getCordisMount, reloadCordisMount } from "./fiberMount.ts"

export type CordisFiberControl = {
  readonly state: FiberState
  readonly inertia: Promise<void> | undefined
  await: () => Promise<Instance.Instance>
  update: (config?: unknown, noSave?: boolean) => void | PromiseLike<unknown>
  restart: () => Promise<Instance.Instance>
}

export {
  clearStickyError,
  getCordisUid,
  getFiberInertia,
  getStickyError,
  setFiberInertia,
  setStickyError
} from "./fiberMeta.ts"

/** Sync Cordis `fiber.state` from L1 + sticky error + uid. */
export const readFiberState = (fiber: Instance.Instance): FiberState => {
  if (getCordisUid(fiber) === null) {
    return FiberState.DISPOSED
  }
  if (hasStickyError(fiber)) {
    return FiberState.FAILED
  }
  const status = Effect.runSync(fiber.status)
  return fromInstanceStatus(status)
}

/**
 * Attach Cordis control getters on the Instance (and return an Object.create
 * wrapper so specs can use `Object.getPrototypeOf(fiber)` as the event target).
 */
export const asCordisFiber = <A extends Instance.Instance>(fiber: A): A => {
  if (!Object.prototype.hasOwnProperty.call(fiber, "state")) {
    Object.defineProperty(fiber, "state", {
      configurable: true,
      enumerable: true,
      get: () => readFiberState(fiber)
    })
  }
  if (!Object.prototype.hasOwnProperty.call(fiber, "inertia")) {
    Object.defineProperty(fiber, "inertia", {
      configurable: true,
      enumerable: true,
      get: () => getFiberInertia(fiber)
    })
  }
  if (typeof (fiber as any).await !== "function") {
    Object.defineProperty(fiber, "await", {
      configurable: true,
      value: async () => {
        while (getFiberInertia(fiber)) {
          await getFiberInertia(fiber)
        }
        // Wait through supervise reload after sticky clear (Failed → Active).
        for (;;) {
          const err = getStickyError(fiber)
          if (err !== undefined) {
            throw err
          }
          const status = Effect.runSync(fiber.status)
          if (status === "Active" || status === "Disposed" || status === "Pending") {
            return fiber
          }
          if (status === "Failed") {
            const sticky = getStickyError(fiber)
            if (sticky !== undefined) {
              throw sticky
            }
            // Hold cleared, supervise still Loading — poll.
          }
          await new Promise((r) => setTimeout(r, 5))
          while (getFiberInertia(fiber)) {
            await getFiberInertia(fiber)
          }
        }
      }
    })
  }
  if (typeof (fiber as any).update !== "function") {
    Object.defineProperty(fiber, "update", {
      configurable: true,
      value: (config?: unknown, _noSave?: boolean) => {
        const mount = getCordisMount(fiber)
        if (mount !== undefined && config !== undefined) {
          mount.config = config
        }
        const status = Effect.runSync(fiber.status)
        // Failed: clear sticky hold so supervise re-enters load (same Instance).
        // Active: bridge reload under the stored activeScope.
        if (status === "Failed") {
          clearStickyError(fiber)
          const task = (fiber as any).await()
          task.catch(() => undefined)
          return task
        }
        clearStickyError(fiber)
        const task = reloadCordisMount(fiber)
        // Cordis: dropped update failures must not become unhandled rejections.
        task.catch(() => undefined)
        return task
      }
    })
  }
  if (typeof (fiber as any).restart !== "function") {
    Object.defineProperty(fiber, "restart", {
      configurable: true,
      value: async () => {
        const status = Effect.runSync(fiber.status)
        if (status === "Failed") {
          clearStickyError(fiber)
          return (fiber as any).await()
        }
        return reloadCordisMount(fiber)
      }
    })
  }

  // Cordis `ctx.use` returns Object.create(fiber) — own props shadow; state delegates.
  const wrap = Object.create(fiber) as A
  return wrap
}
