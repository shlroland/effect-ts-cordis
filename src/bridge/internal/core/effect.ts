import { Cause, Effect, Exit, Scope } from "effect"
import type * as Instance from "../../../engine/Instance.ts"
import { type EffectMeta, symbols } from "../service.ts"
import {
  collectEffectResult,
  type CordisDisposable,
  type CordisEffectResult,
  isThenable,
  runDisposable
} from "../utils.ts"
import type { Context } from "./types.ts"

export type EffectApiOptions = {
  readonly fiber: Instance.Instance
  readonly fiberEffects: Array<CordisDisposable>
  readonly getProvideScope: () => Scope.Scope | undefined
}

/** Cordis `fiber.effect` — LIFO disposers; sync dispose() runs immediately when possible. */
export const createEffectApi = (options: EffectApiOptions): Context["effect"] => {
  const { fiber, fiberEffects, getProvideScope } = options

  return (execute: () => CordisEffectResult, label = "anonymous"): CordisDisposable => {
    const status = Effect.runSync(fiber.status)
    if (status === "Disposed" || status === "Unloading") {
      throw new Error("cannot create effect on inactive context")
    }

    const meta: EffectMeta = { label, children: [] }
    const disposers: Array<CordisDisposable> = []
    let setup: Promise<void> | undefined

    const exit = Effect.runSyncExit(Effect.sync(() => {
      const raw = execute()
      return collectEffectResult(raw, (dispose) => {
        disposers.push(dispose)
        const childMeta = (dispose as any)[symbols.effect] as EffectMeta | undefined
        if (childMeta !== undefined) {
          meta.children.push(childMeta)
          const index = fiberEffects.indexOf(dispose)
          if (index >= 0) {
            fiberEffects.splice(index, 1)
          }
        }
      })
    }))

    if (Exit.isFailure(exit)) {
      // Match Cordis: failed setup still tears down anything already collected.
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          // ignore cleanup errors during failed setup
        }
      }
      throw Cause.squash(exit.cause)
    }

    if (exit.value !== undefined) {
      setup = Promise.resolve(exit.value)
      setup.catch(() => undefined)
    }

    let disposed = false
    let wrapper!: CordisDisposable

    const markDisposed = () => {
      if (disposed) {
        return false
      }
      disposed = true
      const index = fiberEffects.indexOf(wrapper)
      if (index >= 0) {
        fiberEffects.splice(index, 1)
      }
      return true
    }

    const runLIFO = (): Effect.Effect<void> =>
      Effect.gen(function*() {
        const pending = disposers.splice(0).reverse()
        let failure: Cause.Cause<never> | undefined
        for (const dispose of pending) {
          const exit = yield* Effect.exit(runDisposable(dispose))
          if (Exit.isFailure(exit) && failure === undefined) {
            failure = exit.cause
          }
        }
        if (failure !== undefined) {
          return yield* Effect.failCause(failure)
        }
      })

    const disposeEffect = Effect.suspend(() => {
      if (!markDisposed()) {
        return Effect.void
      }
      const wait = setup ?? Promise.resolve()
      return Effect.andThen(
        Effect.promise(async () => {
          await wait.catch(() => undefined)
        }),
        runLIFO()
      )
    })

    // Plugin load → activeScope (provideScope); otherwise fiber.scope until dispose.
    const ownerScope = getProvideScope() ?? fiber.scope
    Effect.runSync(Scope.addFinalizer(ownerScope, disposeEffect))

    wrapper = (() => {
      if (!markDisposed()) {
        return
      }
      // Cordis sync dispose(): run LIFO before return when setup is sync.
      if (setup === undefined) {
        const pending: Array<PromiseLike<void>> = []
        for (const dispose of disposers.splice(0).reverse()) {
          try {
            const result = dispose()
            if (isThenable(result)) {
              pending.push(result)
            }
          } catch {
            // ignore individual cleanup errors
          }
        }
        if (pending.length > 0) {
          return Promise.all(pending).then(() => undefined)
        }
        return
      }
      return Effect.runPromise(
        Effect.andThen(
          Effect.promise(async () => {
            await setup!.catch(() => undefined)
          }),
          runLIFO()
        )
      )
    }) as CordisDisposable
    Object.defineProperty(wrapper, symbols.effect, {
      value: meta,
      configurable: true
    })
    fiberEffects.push(wrapper)
    return wrapper
  }
}
