import { Cause, Effect, Exit, Scope } from "effect"
import type * as Instance from "../../../engine/Instance.ts"
import { type EffectMeta, symbols } from "../service.ts"
import { collectEffectResult, type CordisDisposable, type CordisEffectResult, runDisposable } from "../utils.ts"
import type { Context } from "./types.ts"

export type EffectApiOptions = {
  readonly fiber: Instance.Instance
  readonly fiberEffects: Array<CordisDisposable>
  readonly getProvideScope: () => Scope.Scope | undefined
}

/** Cordis `fiber.effect` — setupScope owns LIFO disposers; ownerScope closes it. */
export const createEffectApi = (options: EffectApiOptions): Context["effect"] => {
  const { fiber, fiberEffects, getProvideScope } = options

  return (execute: () => CordisEffectResult, label = "anonymous"): CordisDisposable => {
    const status = Effect.runSync(fiber.status)
    if (status === "Disposed" || status === "Unloading") {
      throw new Error("cannot create effect on inactive context")
    }

    const meta: EffectMeta = { label, children: [] }
    // Own Scope so sync setup failure and later unload share one LIFO dispose path.
    const setupScope = Effect.runSync(Scope.make())
    let setup: Promise<void> | undefined

    const exit = Effect.runSyncExit(Effect.sync(() => {
      const raw = execute()
      return collectEffectResult(raw, (dispose) => {
        const childMeta = (dispose as any)[symbols.effect] as EffectMeta | undefined
        if (childMeta !== undefined) {
          meta.children.push(childMeta)
          const index = fiberEffects.indexOf(dispose)
          if (index >= 0) {
            fiberEffects.splice(index, 1)
          }
        }
        Effect.runSync(
          Scope.addFinalizer(
            setupScope,
            runDisposable(dispose).pipe(Effect.ignore)
          )
        )
      })
    }))

    if (Exit.isFailure(exit)) {
      // Match Cordis: failed setup still tears down anything already collected.
      Effect.runSync(Scope.close(setupScope, exit).pipe(Effect.ignore))
      throw Cause.squash(exit.cause)
    }

    if (exit.value !== undefined) {
      setup = Promise.resolve(exit.value)
      setup.catch(() => undefined)
    }

    let disposed = false
    let wrapper!: CordisDisposable
    const disposeEffect = Effect.suspend(() => {
      if (disposed) {
        return Effect.void
      }
      disposed = true
      const index = fiberEffects.indexOf(wrapper)
      if (index >= 0) {
        fiberEffects.splice(index, 1)
      }
      const wait = setup ?? Promise.resolve()
      return Effect.promise(() => wait.catch(() => undefined)).pipe(
        Effect.andThen(Scope.close(setupScope, Exit.void)),
        Effect.ignore
      )
    })

    // Plugin load → activeScope (provideScope); otherwise fiber.scope until dispose.
    const ownerScope = getProvideScope() ?? fiber.scope
    Effect.runSync(Scope.addFinalizer(ownerScope, disposeEffect))

    wrapper = (() => Effect.runPromise(disposeEffect)) as CordisDisposable
    Object.defineProperty(wrapper, symbols.effect, {
      value: meta,
      configurable: true
    })
    fiberEffects.push(wrapper)
    return wrapper
  }
}
