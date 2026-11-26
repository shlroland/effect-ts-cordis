import { Effect, Exit, Scope } from "effect"
import type * as Instance from "../../../engine/Instance.ts"
import { type EffectMeta, symbols } from "../service.ts"
import { collectEffectResult, type CordisDisposable, runDisposable, runImmediate } from "../utils.ts"
import type { Context } from "./types.ts"

export type EffectApiOptions = {
  readonly fiber: Instance.Instance
  readonly fiberEffects: Array<CordisDisposable>
  readonly scope: Scope.Scope
}

export const createEffectApi =
  ({ fiber, fiberEffects, scope }: EffectApiOptions) =>
  (execute: (cleanup: Scope.Scope) => ReturnType<Parameters<Context["effect"]>[0]>, label = "anonymous") => {
    const status = Effect.runSync(fiber.status)
    if (status === "Disposed" || status === "Unloading" || scope.state._tag === "Closed") {
      throw new Error("cannot create effect on inactive context")
    }

    const cleanup = Effect.runSync(Scope.make("sequential"))
    const meta: EffectMeta = { label, children: [] }
    const setup = Promise.withResolvers<void>()
    let settingUp = true
    let finished = false

    const remove = (disposable: CordisDisposable) => {
      const index = fiberEffects.indexOf(disposable)
      if (index >= 0) fiberEffects.splice(index, 1)
    }
    const close = Effect.runSync(Effect.cached(
      Effect.suspend(() => settingUp ? Effect.promise(() => setup.promise) : Effect.void).pipe(
        Effect.andThen(Scope.close(cleanup, Exit.void)),
        Effect.ensuring(Effect.sync(() => {
          finished = true
          remove(dispose)
        })),
        Effect.uninterruptible
      )
    ))
    const dispose = () => finished ? undefined : runImmediate(close)
    Object.defineProperty(dispose, symbols.effect, { value: meta })
    fiberEffects.push(dispose)
    Effect.runSync(Scope.addFinalizer(scope, close))

    const settle = () => {
      settingUp = false
      setup.resolve()
    }
    try {
      const pending = collectEffectResult(execute(cleanup), (finalize) => {
        const child: unknown = Reflect.get(finalize, symbols.effect)
        if (child && typeof child === "object" && "label" in child && "children" in child) {
          meta.children.push(child as EffectMeta)
          remove(finalize)
        }
        Effect.runSync(Scope.addFinalizer(cleanup, runDisposable(finalize)))
      })
      if (pending === undefined) {
        settle()
        return dispose
      }
      const ready = pending.then(settle, async (error: unknown) => {
        settle()
        await Effect.runPromise(Effect.exit(close))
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
      settle()
      runImmediate(Effect.exit(close))
      throw error
    }
  }
