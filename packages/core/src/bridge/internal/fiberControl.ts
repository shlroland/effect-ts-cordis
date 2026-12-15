/**
 * Cordis Fiber control-plane surface on Instance (S6.H1).
 * `state` / `inertia` / `await` / `update` / `restart` — config reload grows here.
 */
import { Deferred, Effect, Option, Stream } from "effect"
import * as Instance from "../../engine/Instance.ts"
import { CurrentCleanup } from "../../engine/Instance/internal/current.ts"
import * as Registry from "../../engine/Registry.ts"
import { FiberState, fromInstanceStatus } from "../FiberState.ts"
import { detachDisposer } from "./core/disposerOwnership.ts"
import type { ComponentRuntime } from "./core/plugin.ts"
import type { Context } from "./core/types.ts"
import { getFiberInjectMeta } from "./fiberInject.ts"
import { getCordisUid } from "./lifecycleEvents.ts"
import type { ComponentConfig } from "./pluginEntry.ts"
import { currentCleanup, isThenable } from "./utils.ts"

interface Mount {
  readonly config: ComponentConfig
  readonly context: Context
  readonly transformConfig?: ((ctx: Context, value: unknown) => unknown) | undefined
}

interface ConfigIssue {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

const validationError = Symbol.for("ValidationError")

export class ValidationError extends TypeError {
  readonly [validationError] = true
  override readonly name = "ValidationError"

  constructor(readonly issues: ReadonlyArray<ConfigIssue>) {
    super(
      "invalid config:\n" + issues.map(({ message, path }) => {
        const location = ValidationError.normalizePath(path).map(String).join(".")
        return location ? `  - ${message} (at ${location})` : `  - ${message}`
      }).join("\n")
    )
  }

  static is(error: unknown): error is ValidationError {
    return typeof error === "object" && error !== null && validationError in error && error[validationError] === true
  }

  static normalizePath(path: ConfigIssue["path"] = []): Array<PropertyKey> {
    return path.map((segment) => typeof segment === "object" ? segment.key : segment)
  }
}

const synchronousConfig = (value: unknown, phase: "validation" | "resolution") => {
  if (!isThenable(value)) return value
  // The synchronous contract rejects this result now. Also observe a later rejection.
  void Promise.resolve(value).catch(() => undefined)
  throw new TypeError(`expected synchronous config ${phase}`)
}

export const resolveCordisConfig = (schema: unknown, value: unknown): unknown => {
  if (schema && (typeof schema === "object" || typeof schema === "function") && "~standard" in schema) {
    const standard = schema["~standard"]
    if (standard && typeof standard === "object" && "validate" in standard && typeof standard.validate === "function") {
      const result = synchronousConfig(standard.validate(value), "validation")
      if (result && typeof result === "object" && "issues" in result && Array.isArray(result.issues)) {
        throw new ValidationError(result.issues)
      }
      if (result && typeof result === "object" && "value" in result) return result.value
      throw new TypeError("expected synchronous config validation")
    }
  }
  return typeof schema === "function" ? synchronousConfig(schema(value), "resolution") : value
}

export interface CordisEntry {
  readonly id: string
  readonly options: { readonly id: string; readonly name: string }
}

export type CordisFiber = Instance.Instance & {
  readonly uid: number | null
  readonly state: FiberState
  readonly inertia: Promise<void> | undefined
  readonly ctx: Context
  readonly parent: Context
  readonly entry?: CordisEntry
  readonly runtime?: ComponentRuntime
  readonly config: unknown
  rawConfig: unknown
  readonly effectiveConfig: unknown
  readonly inject: Readonly<Record<string, unknown>>
  readonly resolveConfig: (value: unknown) => unknown
  readonly assertActive: () => void
  readonly await: () => Promise<CordisFiber>
  readonly dispose: () => Promise<void>
  readonly leak: (dispose: () => void | PromiseLike<void>) => boolean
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

const awaitReload = (fiber: Instance.Instance, completed: typeof fiber.reload.pending) =>
  completed === undefined ? Promise.resolve(fiber) : Effect.runPromise(Deferred.await(completed)).then(() => fiber)

/**
 * Attach Cordis control getters on the Instance (and return an Object.create
 * wrapper so specs can use `Object.getPrototypeOf(fiber)` as the event target).
 */
export const asCordisFiber = (fiber: Instance.Instance, registry: Registry.Registry, mount?: Mount) => {
  const instance = fiber as CordisFiber
  let rawRevision = 0
  if (mount !== undefined) {
    const raw = {
      configurable: true,
      enumerable: true,
      get: () => mount.config.value,
      set: (value: unknown) => {
        rawRevision++
        mount.config.value = value
      }
    }
    Object.defineProperties(fiber, {
      config: raw,
      rawConfig: raw,
      effectiveConfig: { get: () => mount.config.effective }
    })
  }
  if (!("assertActive" in fiber)) {
    Object.defineProperties(fiber, {
      parent: { get: () => mount?.context ?? instance.ctx },
      inject: { get: () => getFiberInjectMeta(fiber)?.inject ?? {} },
      _checkImpl: { value: () => Effect.runSync(registry.notify()) },
      resolveConfig: {
        value: (value: unknown) => {
          const transform = mount?.transformConfig
          const config: unknown = instance.ctx.waterfall(
            "internal/config",
            instance,
            () => transform === undefined ? value : synchronousConfig(transform(instance.ctx, value), "resolution")
          )
          return synchronousConfig(config, "resolution")
        }
      },
      assertActive: {
        value: () => {
          if (Effect.runSync(fiber.status) === "Disposed") throw new Error("INACTIVE_EFFECT")
        }
      },
      leak: {
        value: (dispose: () => void | PromiseLike<void>) => detachDisposer(fiber, dispose)
      }
    })
  }
  let disposal: Promise<void> | undefined
  if (!("dispose" in fiber)) {
    const dispose = Instance.dispose(fiber).pipe(Effect.provideService(Registry.Registry, registry))
    Object.defineProperty(fiber, "dispose", {
      configurable: true,
      value: () => {
        if (disposal === undefined) {
          const completion = Promise.withResolvers<void>()
          disposal = completion.promise
          Instance.requestDispose(fiber)
          void Effect.runPromise(dispose).then(completion.resolve, completion.reject)
        }
        const cleanup = currentCleanup()
        if (cleanup !== undefined && Instance.isDisposing(fiber)) {
          void disposal.catch(() => undefined)
          return Effect.runPromise(dispose.pipe(Effect.provideService(CurrentCleanup, cleanup)))
        }
        return disposal
      }
    })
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
    let activation: Promise<void> | undefined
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
        if (inertia !== undefined) return inertia
        if (getCordisUid(fiber) === null || Effect.runSync(fiber.status) !== "Loading") return undefined
        return activation ??= Effect.runPromise(fiber.states.pipe(
          Stream.filter(({ status }) => status !== "Loading"),
          Stream.runHead,
          Effect.asVoid
        )).finally(() => {
          activation = undefined
        })
      }
    })
  }
  const awaitFiber = async () => {
    if (disposal === undefined) await Effect.runPromise(awaitSettled(instance))
    await disposal
    return instance
  }
  if (!("await" in fiber && typeof fiber.await === "function")) {
    Object.defineProperty(fiber, "await", {
      configurable: true,
      value: awaitFiber
    })
  }
  let latestUpdate = 0
  let activeUpdates = 0
  let latestReload: typeof fiber.reload.pending
  const finishUpdate = () => {
    if (--activeUpdates === 0) latestReload = undefined
  }
  const update = (...args: [config?: unknown, noSave?: boolean]) => {
    const status = Effect.runSync(fiber.status)
    if (status === "Disposed") throw new Error("cannot update a disposed plugin")
    if (mount === undefined) return Promise.resolve(fiber)
    const { generation } = mount.config
    const [config, noSave] = args
    const candidate = args.length === 0 ? mount.config.value : config
    // Loading still has a running apply, so a listener can accept the update without a second start.
    const executing = status === "Active" || status === "Loading"
    const resolved = executing ? instance.resolveConfig(candidate) : candidate
    const scope = executing ? instance.ctx.activeScope : undefined
    const revision = ++latestUpdate
    const rawAtStart = rawRevision
    const canCommit = () =>
      generation === mount.config.generation && rawAtStart === rawRevision && !Instance.isDisposeRequested(fiber) &&
      fiber.scope.state._tag !== "Closed"
    latestReload = undefined
    let reloading = false
    const reload = () => {
      reloading = true
      if (generation !== mount.config.generation) return awaitReload(fiber, fiber.reload.pending)
      // A delayed next() shares the latest update's outcome even after the engine settles it.
      if (revision !== latestUpdate) return awaitReload(fiber, latestReload)
      // A coalesced restart can replace this request. Keep the target on the mount,
      // respecting rawConfig writes made while the listener was waiting to call next().
      if (canCommit()) mount.config.value = candidate
      latestReload = fiber.reload.enqueue(() => {})
      return awaitReload(fiber, latestReload)
    }
    const accept = (result: unknown) => {
      if (!reloading && revision === latestUpdate && canCommit() && scope?.state._tag !== "Closed") {
        mount.config.value = candidate
        mount.config.effective = resolved
      }
      return result
    }
    activeUpdates++
    let asynchronous = false
    try {
      if (!noSave) mount.context.emit("internal/commit", fiber, candidate)
      const result = executing
        ? mount.context.waterfall(fiber, "internal/update", resolved, reload)
        : reload()
      if (!isThenable(result)) return accept(result)
      const task = Promise.resolve(result).then(accept)
      task.then(finishUpdate, finishUpdate)
      asynchronous = true
      return task
    } finally {
      if (!asynchronous) finishUpdate()
    }
  }
  if (!("update" in fiber && typeof fiber.update === "function")) {
    Object.defineProperty(fiber, "update", { configurable: true, value: update })
  }
  if (!("restart" in fiber && typeof fiber.restart === "function")) {
    Object.defineProperty(fiber, "restart", {
      configurable: true,
      value: mount === undefined ? awaitFiber : () => awaitReload(fiber, fiber.reload.enqueue(() => {}))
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
