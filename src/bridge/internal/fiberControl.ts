/**
 * Cordis Fiber control-plane surface on Instance (S6.H1).
 * `state` / `inertia` / `await` / `update` / `restart` — config reload grows here.
 */
import { Deferred, Effect, Option, Stream } from "effect"
import * as Instance from "../../engine/Instance.ts"
import * as Registry from "../../engine/Registry.ts"
import { FiberState, fromInstanceStatus } from "../FiberState.ts"
import type { Context } from "./core/types.ts"
import { getFiberInjectMeta } from "./fiberInject.ts"
import { getCordisUid } from "./lifecycleEvents.ts"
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
  readonly uid: number | null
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

const awaitSettled = Effect.fn("Cordis.await")(
  function*(fiber: CordisFiber) {
    for (;;) {
      const inertia = fiber.inertia
      if (inertia !== undefined) {
        yield* Effect.promise(() => inertia)
        continue
      }
      const settled = yield* fiber.states.pipe(
        Stream.filter(({ status, waitReason }) =>
          status === "Active" || status === "Disposed" || status === "Failed"
          || (status === "Pending" && Option.isSome(waitReason))
        ),
        Stream.runHead
      )
      if (fiber.inertia !== undefined) continue
      if (Option.isSome(settled) && Option.isSome(settled.value.failure)) {
        return yield* Effect.failCause(settled.value.failure.value)
      }
      return fiber
    }
  }
)

const runReload = (fiber: Instance.Instance, prepare: () => void) =>
  Effect.runPromise(fiber.reload.request(prepare)).then(() => fiber)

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
      get: () => getCordisUid(fiber) === null ? FiberState.DISPOSED : fromInstanceStatus(Effect.runSync(fiber.status))
    })
  }
  if (!Object.prototype.hasOwnProperty.call(fiber, "inertia")) {
    let pending: typeof fiber.reload.pending
    let inertia: Promise<void> | undefined
    Object.defineProperty(fiber, "inertia", {
      configurable: true,
      enumerable: true,
      get: () => {
        const request = getCordisUid(fiber) === null ? undefined : fiber.reload.pending
        if (request !== pending) {
          pending = request
          inertia = request === undefined
            ? undefined
            : Effect.runPromise(Deferred.await(request).pipe(Effect.exit, Effect.asVoid))
        }
        return inertia
      }
    })
  }
  const awaitFiber = () => Effect.runPromise(awaitSettled(instance))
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
