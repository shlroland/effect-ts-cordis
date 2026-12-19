import { Cause, Effect, Exit, Scope } from "effect"
import * as Instance from "../../../engine/Instance.ts"
import { Cleanup, CurrentCleanup } from "../../../engine/Instance/internal/current.ts"
import type { CordisFiber } from "../fiberControl.ts"
import { getFiberInjectMeta } from "../fiberInject.ts"
import {
  collectEffectResult,
  type CordisDisposable,
  type CordisEffectResult,
  currentCleanup,
  isThenable,
  runDisposable,
  runImmediate
} from "../utils.ts"
import { detachDisposer, ownDisposer, ownsDisposer } from "./disposerOwnership.ts"
import type { Context } from "./types.ts"
import { contextRoot } from "./types.ts"

// Early registrations belong to the first load. Until it starts, the instance
// owns them so disposing a plugin that never leaves Pending still releases them.
const pendingScopes = new WeakMap<Instance.Instance, Scope.Closeable>()

export const registrationScope = (fiber: CordisFiber, activeScope?: Scope.Scope): Scope.Scope => {
  if (activeScope !== undefined) return activeScope
  if (getFiberInjectMeta(fiber)?.isRoot !== false) return fiber.scope
  const current = fiber.ctx?.activeScope
  if (current !== undefined) {
    if (current.state._tag !== "Closed") return current
    // A Loading notification precedes installing the next activation context.
    const status = Effect.runSync(fiber.status)
    if (status !== "Pending" && status !== "Loading") return current
  }
  let pending = pendingScopes.get(fiber)
  if (pending === undefined) {
    pending = Effect.runSync(Scope.fork(fiber.scope))
    pendingScopes.set(fiber, pending)
  }
  return pending
}

export const adoptPendingScope = (fiber: Instance.Instance, scope: Scope.Scope) => {
  const pending = pendingScopes.get(fiber)
  if (pending === undefined) return Effect.void
  pendingScopes.delete(fiber)
  return Scope.addFinalizer(scope, Scope.close(pending, Exit.void))
}

export type EffectApiOptions = {
  readonly fiber: Instance.Instance
  readonly getScope: () => Scope.Scope
}

const addDisposer = (fiber: Instance.Instance, cleanup: Scope.Scope) => (finalize: CordisDisposable) => {
  Effect.runSync(Scope.addFinalizer(
    cleanup,
    runDisposable(finalize).pipe(Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
      return Effect.sync(() => {
        const current = (fiber as Instance.Instance & { readonly ctx?: Context }).ctx
        const root = current === undefined ? undefined : current[contextRoot] ?? current
        root?.logger.error(Cause.squash(cause))
      })
    }))
  ))
}

const drain = async (outstanding: Set<Promise<void>>) => {
  while (outstanding.size > 0) await Promise.allSettled(outstanding)
}

/** The load can be interrupted while its JS promise is still producing resources. */
const releaseLateResult = async (fiber: Instance.Instance, result: unknown) => {
  const cleanup = Effect.runSync(Scope.make("sequential"))
  const outstanding = new Set<Promise<void>>()
  try {
    await collectEffectResult(result, addDisposer(fiber, cleanup), () => true, outstanding)
  } finally {
    await drain(outstanding)
    await Effect.runPromise(Scope.close(cleanup, Exit.void))
  }
}

// Withdrawal enters Unloading before child cleanup, while the parent's scope is still open.
const isClosing = (fiber: Instance.Instance, scope: Scope.Scope) =>
  scope.state._tag === "Closed" || Instance.isDisposeRequested(fiber) || Effect.runSync(fiber.status) === "Unloading"

export const adoptPluginResult = (ctx: Context, scope: Scope.Scope, result: unknown): void | PromiseLike<unknown> => {
  if (result == null) return
  if (isClosing(ctx.fiber, scope)) return releaseLateResult(ctx.fiber, result)
  const dispose = ctx.effect(() => result as CordisEffectResult)
  if (isThenable(dispose)) return dispose
}

export const createEffectApi =
  ({ fiber, getScope }: EffectApiOptions) =>
  (execute: (cleanup: Scope.Scope) => ReturnType<Parameters<Context["effect"]>[0]>) => {
    const scope = getScope()
    const status = Effect.runSync(fiber.status)
    if (status === "Disposed" || status === "Unloading" || scope.state._tag === "Closed") {
      throw new Error("cannot create effect on inactive context")
    }

    const registration = Effect.runSync(Scope.fork(scope))
    const cleanup = Effect.runSync(Scope.make("sequential"))
    const setup = Promise.withResolvers<void>()
    let settingUp = true
    let finished = false
    let aborted = false

    let closing: Cleanup | undefined
    const run = Effect.runSync(Effect.cached(
      Effect.suspend(() => settingUp ? Effect.promise(() => setup.promise) : Effect.void).pipe(
        Effect.andThen(Scope.close(cleanup, Exit.void)),
        Effect.uninterruptible
      )
    ))
    const close = (owned: boolean) =>
      Effect.flatMap(CurrentCleanup, (current) => {
        const caller = current ?? currentCleanup()
        if (finished || caller?.contains(cleanup)) return Effect.void
        if (closing !== undefined) return closing.join(caller, run)
        // Track this registration separately from its owner. A sibling or an
        // outside caller must still join, even when the callback awaits itself.
        const owner = owned ? new Cleanup(fiber.scope, caller) : undefined
        const task = new Cleanup(cleanup, owner ?? caller)
        closing = task
        return run.pipe(
          Effect.provideService(CurrentCleanup, task),
          Effect.ensuring(
            Effect.sync(() => {
              task.finish()
              owner?.finish()
              closing = undefined
              finished = true
            }).pipe(Effect.andThen(Scope.close(registration, Exit.void)))
          )
        )
      })
    const closeForOwner = () => close(ownsDisposer(fiber, dispose))
    const dispose = () => {
      aborted = true
      return finished ? undefined : runImmediate(closeForOwner())
    }
    // A leaked disposer stays callable, but this fiber's unload skips it.
    const release = Effect.suspend(() => {
      if (!detachDisposer(fiber, dispose)) return Effect.void
      aborted = true
      return close(true)
    })
    // Setup can throw after yielding an async disposer. Unload must join that rollback.
    ownDisposer(fiber, dispose)
    Effect.runSync(Scope.addFinalizer(registration, release))

    const settle = () => {
      settingUp = false
      setup.resolve()
    }
    const outstanding = new Set<Promise<void>>()
    const rollback = () => {
      aborted = true
      if (outstanding.size === 0) {
        settle()
        return runImmediate(Effect.exit(closeForOwner()))
      }
      // Surface the first error now. Ownership keeps unload waiting for sibling results.
      void drain(outstanding).then(settle)
      runImmediate(Effect.exit(closeForOwner()))
    }
    try {
      const pending = collectEffectResult(
        execute(cleanup),
        addDisposer(fiber, cleanup),
        () => aborted || fiber.reload.hasQueued || (isClosing(fiber, scope) && ownsDisposer(fiber, dispose)),
        outstanding
      )
      if (pending === undefined) {
        settle()
        return dispose
      }
      const ready = pending.then(settle, async (error: unknown) => {
        await rollback()
        throw error
      })
      ready.catch(() => undefined)
      const disposeAfterSetup = () => dispose()
      return Object.assign(dispose, {
        // oxlint-disable-next-line unicorn/no-thenable -- Cordis exposes an awaitable disposer.
        then: <A = CordisDisposable, B = never>(
          onFulfilled?: ((value: CordisDisposable) => A | PromiseLike<A>) | null,
          onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
        ) => ready.then(() => disposeAfterSetup).then(onFulfilled, onRejected)
      })
    } catch (error) {
      rollback()
      throw error
    }
  }
