import { Effect, Exit, Option, Scope } from "effect"
import type * as Events from "../../../engine/Events.ts"
import type * as Instance from "../../../engine/Instance.ts"
import { cordisArgs, isCordisArgs, toEffect } from "../utils.ts"
import type { Context } from "./types.ts"

export type EventsBridgeOptions = {
  readonly fiber: Instance.Instance
  readonly events: Events.Events
  readonly runtimeScope: Scope.Scope
  /** Register listeners as effects so `fiber.getEffects()` / unload match Cordis. */
  readonly effect: Context["effect"]
}

/** Cordis-shaped on / once / emit / serial / bail / parallel / waterfall over L1 Events. */
export const createEventsBridge = (
  options: EventsBridgeOptions
): Pick<Context, "on" | "once" | "emit" | "serial" | "bail" | "parallel" | "waterfall"> => {
  const { fiber, events, runtimeScope, effect } = options

  const on: Context["on"] = (name, listener, _options?) => {
    const status = Effect.runSync(fiber.status)
    if (status === "Disposed") {
      throw new Error("cannot create effect on inactive context")
    }

    const label = `ctx.on(${JSON.stringify(name)})`
    return effect(() => {
      const listenerScope = Effect.runSync(Scope.fork(runtimeScope))
      Effect.runSync(
        events.on(name as any, (payload, next) => {
          const syncNext = next ? () => Effect.runSync(next()) : undefined
          if (isCordisArgs(payload)) {
            return toEffect(
              syncNext !== undefined
                ? listener(...payload.args, syncNext)
                : listener(...payload.args)
            )
          }
          return toEffect(
            syncNext !== undefined ? listener(payload, syncNext) : listener(payload)
          )
        }).pipe(
          Effect.provideService(Scope.Scope, listenerScope)
        )
      )

      return () => {
        Effect.runSync(Scope.close(listenerScope, Exit.void))
      }
    }, label)
  }

  return {
    on,
    once(name, listener, options?) {
      let dispose: (() => void | PromiseLike<void>) | undefined
      dispose = on(name, (...args: Array<any>) => {
        const result = listener(...args)
        dispose?.()
        return result
      }, options)
      return dispose
    },
    emit(name, ...args) {
      const payload = args.length === 1 ? args[0] : cordisArgs(...args)
      Effect.runFork(events.emit(name as any, payload))
    },
    serial(name, payload) {
      return Effect.runPromise(
        events.bail(name as any, payload).pipe(
          Effect.map((bailed) => Option.getOrUndefined(bailed))
        )
      )
    },
    bail(name, payload) {
      return Effect.runSync(
        events.bail(name as any, payload).pipe(
          Effect.map((bailed) => Option.getOrUndefined(bailed))
        )
      )
    },
    parallel(name, payload) {
      return Effect.runPromise(events.parallel(name as any, payload))
    },
    waterfall(name, payload, inner) {
      return Effect.runSync(
        events.waterfall(name as any, payload, () => toEffect(inner()))
      )
    }
  }
}
