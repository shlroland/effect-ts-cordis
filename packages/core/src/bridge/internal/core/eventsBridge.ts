import { Effect, Option, Scope } from "effect"
import * as Events from "../../../engine/Events.ts"
import { addSyncStatusListener } from "../lifecycleEvents.ts"
import { cordisArgs, eventFilter, isCordisArgs, isThenable, runImmediate, toEffect } from "../utils.ts"
import type { createEffectApi } from "./effect.ts"
import type { Context, EventArguments } from "./types.ts"

const unpack = (first: EventArguments[0], rest: Array<unknown>) => {
  if (typeof first === "string" || typeof first === "symbol") {
    return { name: first, payload: rest.length === 1 ? rest[0] : cordisArgs(rest) }
  }
  const name = rest.shift()
  if (typeof name !== "string" && typeof name !== "symbol") throw new TypeError("expected an event name")
  return { name, payload: cordisArgs(rest, first) }
}

export const createEventsBridge = (
  sharedEvents: Events.Events,
  effect: ReturnType<typeof createEffectApi>
): Pick<Context, "on" | "once" | "emit" | "serial" | "bail" | "parallel" | "waterfall" | "events"> => {
  const events = Events.typed<Events.OpenEventsMap>(sharedEvents)
  const register = (
    context: Context,
    name: Parameters<Context["on"]>[0],
    listener: Parameters<Context["on"]>[1],
    options?: Parameters<Context["on"]>[2],
    once = false
  ) => {
    const global = typeof options === "object" && options.global === true
    const filter = (payload: unknown) => {
      if (!isCordisArgs(payload) || payload.receiver === null) return true
      const receiver = payload.receiver
      if (name === "internal/update") return receiver === context.fiber
      const accepts: unknown = Reflect.get(receiver, eventFilter)
      return typeof accepts !== "function" || Boolean(Reflect.apply(accepts, receiver, [context]))
    }
    const prepend = typeof options === "boolean" ? options : options?.prepend === true
    const dispose = effect((scope) => {
      // Both status dispatch paths share this scope. Close it before invoking user code, including reentrant calls.
      const invoke = (receiver: object | null, args: ReadonlyArray<unknown>) => {
        if (once && name === "internal/status") dispose()
        return Reflect.apply(listener, receiver, args)
      }
      Effect.runSync(
        events.on(name, (payload, next) => {
          const { receiver, args } = isCordisArgs(payload) ? payload : { receiver: null, args: [payload] }
          return toEffect(
            invoke(receiver, next === undefined ? args : [...args, () => runImmediate(next())])
          )
        }, {
          prepend,
          once,
          filter: global ? undefined : filter
        }).pipe(
          Effect.provideService(Scope.Scope, scope)
        )
      )
      if (name === "internal/status") {
        const removeSync = addSyncStatusListener(sharedEvents, (fiber, oldState) => {
          if (scope.state._tag === "Closed") return
          const result = invoke(null, [fiber, oldState])
          if (isThenable(result)) {
            void Promise.resolve(result).catch((error) => context.logger.error(error)).catch(() => undefined)
          }
        }, prepend)
        Effect.runSync(Scope.addFinalizer(scope, Effect.sync(removeSync)))
      }
    })
    return dispose
  }

  const dispatch: Context["events"]["dispatch"] = (_mode, args) => {
    const first = args[0]
    args.shift()
    const { name, payload } = unpack(first, args)
    const receiver = isCordisArgs(payload) ? payload.receiver : null
    return Effect.runSync(events.callbacks(name, payload)).map((callback) => (...args: Array<unknown>) =>
      runImmediate(callback(cordisArgs(args, receiver)))
    )
  }
  return {
    events: Object.assign(sharedEvents, { dispatch }),
    on(this: Context, name, listener, options) {
      return register(this, name, listener, options)
    },
    once(this: Context, name, listener, options) {
      return register(this, name, listener, options, true)
    },
    emit(first, ...args) {
      const { name, payload } = unpack(first, args)
      Effect.runFork(events.emit(name, payload))
    },
    serial(first, ...args) {
      const { name, payload } = unpack(first, args)
      return Effect.runPromise(Effect.map(events.bail(name, payload), Option.getOrUndefined))
    },
    bail(first, ...args) {
      const { name, payload } = unpack(first, args)
      return Effect.runSync(Effect.map(events.bail(name, payload), Option.getOrUndefined))
    },
    parallel(first, ...args) {
      const { name, payload } = unpack(first, args)
      return Effect.runPromise(events.parallel(name, payload))
    },
    waterfall(first, ...args) {
      const inner: unknown = args.pop()
      if (typeof inner !== "function") throw new TypeError("expected a waterfall continuation")
      const { name, payload } = unpack(first, args)
      return runImmediate(events.waterfall(name, payload, () => toEffect(inner())))
    }
  }
}
