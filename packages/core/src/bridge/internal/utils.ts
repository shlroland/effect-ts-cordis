import { Cause, Effect, Exit, Fiber, Predicate } from "effect"
import { AsyncLocalStorage } from "node:async_hooks"
import { type Cleanup, CurrentCleanup } from "../../engine/Instance/internal/current.ts"

const CordisArgsBrand = Symbol.for("effect-ts-cordis/CordisArgs")

/** Multi-arg Cordis emit payload (e.g. `internal/status(fiber, oldState)`). */
export type CordisArgs = {
  readonly [CordisArgsBrand]: true
  readonly args: ReadonlyArray<unknown>
  readonly receiver: object | null
}

export const cordisArgs = (args: ReadonlyArray<unknown>, receiver: object | null = null): CordisArgs => ({
  [CordisArgsBrand]: true,
  args,
  receiver
})

export const isCordisArgs = (value: unknown): value is CordisArgs =>
  typeof value === "object" && value !== null && CordisArgsBrand in value

export const eventFilter = Symbol.for("cordis.filter")

export const isThenable = Predicate.isPromiseLike

interface StackInfo {
  offset: number
  readonly error: Error
}

/** Attach the Loader entry's source frames to a failed import. */
export const composeError = <A>(run: (info: StackInfo) => A, outerStack?: () => ReadonlyArray<string>): A => {
  const info = { offset: 1, error: new Error() }
  const rethrow = (error: unknown): never => {
    try {
      if (error instanceof Error && typeof error.stack === "string") {
        const frames = outerStack?.()
        if (frames?.length) {
          const lines = error.stack.split("\n")
          const boundary = info.error.stack?.split("\n")[2]
          const index = boundary === undefined ? -1 : lines.indexOf(boundary)
          lines.splice(index < 0 ? lines.length : Math.max(1, index - info.offset), Infinity, ...frames)
          Reflect.set(error, "stack", lines.join("\n"))
        }
      }
    } catch {
      // A loader's stack supplier or a custom stack accessor may itself throw.
    }
    throw error
  }
  try {
    const result = run(info)
    if (!isThenable(result)) return result
    return Promise.resolve(result).catch(rethrow) as A
  } catch (error) {
    return rethrow(error)
  }
}

export const runImmediate = <A, E>(effect: Effect.Effect<A, E>): A | Promise<A> => {
  const fiber = Effect.runFork(effect)
  const exit = fiber.pollUnsafe()
  if (exit === undefined) return Effect.runPromise(Fiber.join(fiber))
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
  return exit.value
}

/** Cordis `withProps` — overlay `props` on `target` for mixin accessor `this`. */
export const withProps = (target: object, props?: object): object => {
  if (props === undefined) {
    return target
  }
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop in props && prop !== "constructor") {
        return Reflect.get(props, prop, receiver)
      }
      return Reflect.get(t, prop, receiver)
    },
    set(t, prop, value, receiver) {
      if (prop in props && prop !== "constructor") {
        return Reflect.set(props, prop, value, receiver)
      }
      return Reflect.set(t, prop, value, receiver)
    }
  })
}

/** Cordis `withProp` — single-property overlay (e.g. `symbols.receiver`). */
export const withProp = (target: object, prop: string | symbol, value: unknown): object =>
  withProps(
    target,
    Object.defineProperty(Object.create(null), prop, {
      value,
      writable: false
    })
  )

/** Lift a Cordis listener return value (sync or Promise) into an Effect. */
export const toEffect = (result: unknown): Effect.Effect<unknown> => {
  if (isThenable(result)) {
    return Effect.promise(() => Promise.resolve(result))
  }
  return Effect.succeed(result)
}

/** Cordis effect disposer: sync or async cleanup. */
export type CordisDisposable = () => void | PromiseLike<void>

/**
 * Cordis `fiber.effect` body result:
 * disposer, promise, sync/async iterable of disposers, or empty.
 */
export type CordisEffectResult =
  | void
  | CordisDisposable
  | PromiseLike<void | CordisDisposable | Iterable<void | CordisDisposable> | AsyncIterable<void | CordisDisposable>>
  | Iterable<void | CordisDisposable | PromiseLike<void | CordisDisposable>>
  | AsyncIterable<void | CordisDisposable | PromiseLike<void | CordisDisposable>>

interface CleanupCallback {
  cleanup: Cleanup | undefined
}

const cleanupCallback = new AsyncLocalStorage<CleanupCallback>()

export const currentCleanup = () => cleanupCallback.getStore()?.cleanup ?? Fiber.getCurrent()?.getRef(CurrentCleanup)

/** Run a Cordis disposer to completion (sync or Promise). */
export const runDisposable = (dispose: CordisDisposable): Effect.Effect<void> =>
  Effect.flatMap(CurrentCleanup, (cleanup) => {
    const callback: CleanupCallback = { cleanup: cleanup ?? cleanupCallback.getStore()?.cleanup }
    return Effect.suspend(() => {
      const result = cleanupCallback.run(callback, dispose)
      return isThenable(result) ? Effect.promise(() => Promise.resolve(result)) : Effect.void
    }).pipe(Effect.ensuring(Effect.sync(() => {
      callback.cleanup = undefined
    })))
  })

// A Cordis generator can return one last disposer. Delegate so IteratorClose still runs on invalid yields.
function* effectValues(iterable: Iterable<unknown>) {
  const last = yield* iterable
  yield last
}

/**
 * Collect disposers from a Cordis effect body (including generators).
 * Returns a setup Promise when async work is needed; otherwise void.
 */
export const collectEffectResult = (
  raw: unknown,
  collect: (dispose: CordisDisposable) => void,
  /** When this becomes true, an async generator stops after the yield already taken. */
  stale: () => boolean,
  outstanding: Set<Promise<void>>
): void | Promise<void> => {
  if (raw == null) {
    return
  }
  if (Predicate.isFunction(raw)) {
    collect(raw as CordisDisposable)
    return
  }
  if (isThenable(raw)) {
    return Promise.resolve(raw).then((value) => {
      const nested = collectEffectResult(value, collect, stale, outstanding)
      return isThenable(nested) ? nested : undefined
    }) as Promise<void>
  }
  if (Predicate.isObjectOrArray(raw) && Symbol.asyncIterator in raw) {
    return (async () => {
      const iterator = (raw as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      const consume = (value: unknown) => collectEffectResult(value, collect, stale, outstanding)
      const stop = async () => {
        // return() enters finally, which may itself yield before returning.
        if (!iterator.return) return
        let step = await iterator.return(undefined)
        while (true) {
          await consume(step.value)
          if (step.done) return
          step = await iterator.next()
        }
      }
      try {
        while (!stale()) {
          const step = await iterator.next()
          const nested = consume(step.value)
          if (isThenable(nested)) await nested
          if (step.done) return
        }
      } catch (error) {
        // An invalid yield throws here, not inside the generator, so close it before the caller runs disposers.
        await stop().catch(() => undefined)
        throw error
      }
      await stop()
    })()
  }
  if (Predicate.isObjectOrArray(raw) && Symbol.iterator in raw) {
    const pending: Array<Promise<void>> = []
    for (const item of effectValues(raw as unknown as Iterable<unknown>)) {
      const nested = collectEffectResult(item, collect, stale, outstanding)
      if (isThenable(nested)) {
        // Observe each promise before requesting the next item, which may throw.
        outstanding.add(nested)
        const settled = () => outstanding.delete(nested)
        nested.then(settled, settled)
        pending.push(nested)
      }
    }
    if (pending.length > 0) {
      return Promise.all(pending).then(() => undefined)
    }
    return
  }
  throw new TypeError("Invalid effect")
}
