/**
 * Cordis mount record — config + reload worker for `fiber.update` / `restart`.
 */
import { Effect } from "effect"
import type { Scope } from "effect"
import type * as Instance from "../../engine/Instance.ts"
import { ensureFiberGetEffects } from "./core/fiberEffects.ts"
import type { Context } from "./core/types.ts"
import { clearStickyError, getFiberInertia, setFiberInertia, setStickyError } from "./fiberMeta.ts"
import { isThenable, runDisposable } from "./utils.ts"

export type CordisMountRecord = {
  config: unknown
  /** Active plugin Scope — refreshed each supervise load. */
  scope: Scope.Scope
  ctx: Context
  readonly run: (ctx: Context, config: unknown) => unknown
}

const mounts = new WeakMap<Instance.Instance, CordisMountRecord>()

export const getCordisMount = (
  fiber: Instance.Instance
): CordisMountRecord | undefined => mounts.get(fiber)

export const registerCordisMount = (
  fiber: Instance.Instance,
  record: CordisMountRecord
): void => {
  mounts.set(fiber, record)
  Object.defineProperty(fiber, "config", {
    configurable: true,
    enumerable: true,
    get: () => mounts.get(fiber)?.config,
    set: (value: unknown) => {
      const mount = mounts.get(fiber)
      if (mount !== undefined) {
        mount.config = value
      }
    }
  })
}

/** Dispose current Cordis effects then re-run apply under the stored activeScope. */
export const reloadCordisMount = (
  fiber: Instance.Instance
): Promise<Instance.Instance> => {
  const mount = mounts.get(fiber)
  if (mount === undefined) {
    return Promise.resolve(fiber)
  }

  const previous = getFiberInertia(fiber)
  const task = (async () => {
    if (previous !== undefined) {
      await previous
    }
    clearStickyError(fiber)
    const roots = ensureFiberGetEffects(fiber).slice()
    for (const dispose of roots.reverse()) {
      await Effect.runPromise(runDisposable(dispose))
    }

    try {
      const result = mount.ctx.runWithProvideScope(mount.scope, () => mount.run(mount.ctx, mount.config))
      if (isThenable(result)) {
        const resolved = await Promise.resolve(result)
        mount.ctx.runWithProvideScope(mount.scope, () => {
          if (resolved != null) {
            mount.ctx.effect(() => resolved as any)
          }
        })
      } else if (result != null) {
        mount.ctx.runWithProvideScope(mount.scope, () => {
          mount.ctx.effect(() => result as any)
        })
      }
      return fiber
    } catch (error) {
      setStickyError(fiber, error)
      throw error
    }
  })()

  const inertia = task.then(
    () => undefined,
    () => undefined
  )
  setFiberInertia(fiber, inertia)

  return task.finally(() => {
    if (getFiberInertia(fiber) === inertia) {
      setFiberInertia(fiber, undefined)
    }
  })
}
