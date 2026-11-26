/**
 * Cordis Fiber control-plane surface on Instance (S6.H1).
 * `state` / `inertia` / `await` / `update` / `restart` — config reload grows here.
 */
import { Effect, Option, Stream } from "effect"
import * as Instance from "../../engine/Instance.ts"
import * as Registry from "../../engine/Registry.ts"
import { FiberState, fromInstanceStatus } from "../FiberState.ts"
import type { Context } from "./core/types.ts"
import { getFiberInjectMeta } from "./fiberInject.ts"
import {
  clearStickyError,
  getCordisUid,
  getFiberInertia,
  getStickyError,
  hasStickyError,
  setFiberInertia
} from "./fiberMeta.ts"
import { isThenable } from "./utils.ts"

interface Mount {
  readonly config: { value: unknown }
  readonly context: Context
  readonly schema: unknown
}

export const resolveCordisConfig = (schema: unknown, value: unknown): unknown => {
  if (typeof schema === "function") return schema(value)
  if (schema && typeof schema === "object" && "~standard" in schema) {
    const standard = schema["~standard"]
    if (standard && typeof standard === "object" && "validate" in standard && typeof standard.validate === "function") {
      const result: unknown = standard.validate(value)
      if (result && typeof result === "object" && "issues" in result && result.issues) {
        throw Object.assign(new TypeError("invalid config"), { issues: result.issues })
      }
      if (result && typeof result === "object" && "value" in result) return result.value
      throw new TypeError("expected synchronous config validation")
    }
  }
  return value
}

export type CordisFiber = Instance.Instance & {
  readonly state: FiberState
  readonly inertia: Promise<void> | undefined
  readonly ctx: Context
  readonly config: unknown
  readonly inject: Readonly<Record<string, unknown>>
  readonly assertActive: () => void
  readonly await: () => Promise<CordisFiber>
  readonly dispose: () => Promise<void>
  readonly update: (config?: unknown, noSave?: boolean) => unknown
  readonly restart: () => Promise<Instance.Instance>
}

export type CordisFiberHandle = CordisFiber & PromiseLike<CordisFiber>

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

const awaitSettled = Effect.fn("Cordis.await")(
  function*(fiber: Instance.Instance) {
    for (;;) {
      const inertia = getFiberInertia(fiber)
      if (inertia !== undefined) {
        yield* Effect.promise(() => inertia)
        continue
      }
      yield* fiber.states.pipe(
        Stream.filter(({ status, waitReason }) =>
          status === "Active" || status === "Disposed" || status === "Failed"
          || (status === "Pending" && Option.isSome(waitReason))
        ),
        Stream.take(1),
        Stream.runDrain
      )
      if (getFiberInertia(fiber) !== undefined) continue
      if (hasStickyError(fiber)) return yield* Effect.fail(getStickyError(fiber))
      return fiber
    }
  }
)

const runReload = (fiber: Instance.Instance, prepare: () => void) => {
  const task = Effect.runPromise(fiber.reload.request(() => {
    clearStickyError(fiber)
    prepare()
  })).then(() => fiber)
  const inertia = task.then(() => undefined, () => undefined)
  setFiberInertia(fiber, inertia)
  return task.finally(() => {
    if (getFiberInertia(fiber) === inertia) setFiberInertia(fiber, undefined)
  })
}

/**
 * Attach Cordis control getters on the Instance (and return an Object.create
 * wrapper so specs can use `Object.getPrototypeOf(fiber)` as the event target).
 */
export const asCordisFiber = (fiber: Instance.Instance, registry: Registry.Registry, mount?: Mount) => {
  const instance = fiber as CordisFiber
  if (mount !== undefined) {
    Object.defineProperty(fiber, "config", {
      configurable: true,
      enumerable: true,
      get: () => mount.config.value,
      set: (value: unknown) => {
        mount.config.value = value
      }
    })
  }
  if (!("assertActive" in fiber)) {
    Object.defineProperties(fiber, {
      inject: { get: () => getFiberInjectMeta(fiber)?.inject ?? {} },
      assertActive: {
        value: () => {
          if (Effect.runSync(fiber.status) === "Disposed") throw new Error("INACTIVE_EFFECT")
        }
      }
    })
  }
  if (!("dispose" in fiber)) {
    const dispose = Effect.runSync(Effect.cached(
      Instance.dispose(fiber).pipe(Effect.provideService(Registry.Registry, registry), Effect.uninterruptible)
    ))
    Object.defineProperty(fiber, "dispose", { value: () => Effect.runPromise(dispose) })
  }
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
  const awaitFiber = () => Effect.runPromise(awaitSettled(fiber))
  if (!("await" in fiber && typeof fiber.await === "function")) {
    Object.defineProperty(fiber, "await", {
      configurable: true,
      value: awaitFiber
    })
  }
  const update = (config?: unknown, noSave?: boolean) => {
    const status = Effect.runSync(fiber.status)
    if (status === "Disposed") throw new Error("cannot update a disposed plugin")
    if (mount === undefined) return Promise.resolve(fiber)
    const candidate = config === undefined ? mount.config.value : config
    const resolved = status === "Active" ? resolveCordisConfig(mount.schema, candidate) : candidate
    const reload = () =>
      runReload(fiber, () => {
        mount.config.value = candidate
      })
    if (!noSave) mount.context.emit("internal/commit", fiber, candidate)
    const result = status === "Active"
      ? mount.context.waterfall(fiber, "internal/update", resolved, reload)
      : reload()
    if (isThenable(result)) {
      const task = Promise.resolve(result)
      task.catch(() => undefined)
      return task
    }
    mount.config.value = candidate
    return result
  }
  if (!("update" in fiber && typeof fiber.update === "function")) {
    Object.defineProperty(fiber, "update", { configurable: true, value: update })
  }
  if (!("restart" in fiber && typeof fiber.restart === "function")) {
    Object.defineProperty(fiber, "restart", {
      configurable: true,
      value: () => runReload(fiber, () => {})
    })
  }

  const wrapped: CordisFiberHandle = Object.create(instance, {
    // oxlint-disable-next-line unicorn/no-thenable -- Cordis exposes an awaitable mount handle.
    then: {
      value: <A, B = never>(
        onFulfilled?: ((value: CordisFiber) => A | PromiseLike<A>) | null,
        onRejected?: ((error: unknown) => B | PromiseLike<B>) | null
      ) => instance.await().then(onFulfilled, onRejected)
    }
  })
  return { instance, wrapped }
}
