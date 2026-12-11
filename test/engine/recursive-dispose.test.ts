import { expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

for (const order of ["root first", "child first", "cleanup starts ancestor"] as const) {
  test(`a recursive cleanup releases its ancestor while outside waiters join (${order})`, async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const root = yield* Instance.make({ name: "root" })
        const entered = yield* Deferred.make<void>()
        const recurse = yield* Deferred.make<void>()
        const returned = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const failure = order === "root first" ? undefined : new Error("cleanup failed after recursive dispose")
        let cleanups = 0
        const plugin = Plugin.gen(function*() {
          const self = yield* Instance.Current
          yield* Effect.addFinalizer(() =>
            Effect.gen(function*() {
              cleanups++
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(recurse)
              yield* Instance.dispose(self)
              yield* Fiber.join(yield* Effect.forkChild(Instance.dispose(root)))
              yield* Deferred.succeed(returned, undefined)
              yield* Deferred.await(release)
              if (failure !== undefined) return yield* Effect.die(failure)
            })
          )
        })
        const mount = yield* Instance.use(plugin, { parent: root })
        const child = (yield* mount.children)[0]!
        yield* child.states.pipe(Stream.filter(({ status }) => status === "Active"), Stream.runHead)

        const initial = yield* Effect.forkChild(Instance.dispose(order === "root first" ? root : child))
        yield* Deferred.await(entered)
        if (order === "cleanup starts ancestor") {
          yield* Deferred.succeed(recurse, undefined)
          yield* Deferred.await(returned)
        }
        const outside = yield* Effect.forkChild(Instance.dispose(root), { startImmediately: true })
        const other = yield* Effect.forkChild(Instance.dispose(root), { startImmediately: true })
        yield* Deferred.succeed(recurse, undefined)
        yield* Deferred.await(returned)
        const waiters = [initial, outside, other]
        const stillWaiting = waiters.map((waiter) => waiter.pollUnsafe() === undefined)
        yield* Deferred.succeed(release, undefined)

        const exits = yield* Fiber.awaitAll(waiters)
        expect(stillWaiting).toEqual([true, true, true])
        for (const exit of exits) {
          if (failure === undefined) expect(Exit.isSuccess(exit)).toBe(true)
          else expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
        }
        expect(cleanups).toBe(1)
        expect(yield* root.status).toBe("Disposed")
      }).pipe(Effect.provide(Registry.layer))
    )
  })
}
