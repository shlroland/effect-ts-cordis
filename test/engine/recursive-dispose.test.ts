import { expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

for (
  const order of [
    "root first",
    "child first",
    "registered child first",
    "cleanup starts ancestor",
    "cleanup starts registered parent"
  ] as const
) {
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
        const registered = order === "registered child first" || order === "cleanup starts registered parent"
        const mount = yield* Instance.use(plugin, registered ? undefined : { parent: root })
        if (registered) yield* root.registerChild(mount)
        const child = (yield* mount.children)[0]!
        yield* child.states.pipe(Stream.filter(({ status }) => status === "Active"), Stream.runHead)

        const first = registered ? mount : order === "root first" ? root : child
        const initial = yield* Effect.forkChild(Instance.dispose(first))
        yield* Deferred.await(entered)
        if (order === "cleanup starts ancestor" || order === "cleanup starts registered parent") {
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

test("a detached fiber from a finished child cleanup joins a still-closing parent", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const parent = yield* Instance.make({ name: "parent" })
    const child = yield* Instance.make({ name: "child", parent })
    const start = yield* Deferred.make<void>()
    const spawned = yield* Deferred.make<Fiber.Fiber<void>>()
    const parentCleanup = yield* Deferred.make<void>()
    const requested = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const failure = new Error("parent cleanup failed")
    yield* Scope.addFinalizer(
      parent.scope,
      Effect.gen(function*() {
        yield* Deferred.succeed(parentCleanup, undefined)
        yield* Deferred.await(release)
        return yield* Effect.die(failure)
      })
    )
    yield* Scope.addFinalizer(
      child.scope,
      Effect.gen(function*() {
        const detached = yield* Effect.forkDetach(Effect.gen(function*() {
          yield* Deferred.await(start)
          const wait = yield* Effect.forkChild(Instance.dispose(parent), { startImmediately: true })
          yield* Deferred.succeed(requested, undefined)
          yield* Fiber.join(wait)
        }))
        yield* Deferred.succeed(spawned, detached)
      })
    )

    const outer = yield* Effect.forkChild(Instance.dispose(parent))
    const detached = yield* Deferred.await(spawned)
    yield* Deferred.await(parentCleanup)
    yield* Deferred.succeed(start, undefined)
    yield* Deferred.await(requested)
    yield* Deferred.succeed(release, undefined)
    for (const exit of yield* Fiber.awaitAll([outer, detached])) {
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
    }
  }))
})

test("a cleanup can dispose a transitive provider without releasing it before its consumers", async () => {
  const db = Plugin.service("test/db")<string>()
  const store = Plugin.service("test/store")<string>()
  const order: Array<string> = []
  let owner!: Instance.Instance
  const database = Plugin.effect(db, function*() {
    owner = yield* Instance.Current
    yield* Effect.addFinalizer(() => Effect.sync(() => order.push("db")))
    return "db"
  })
  const storage = Plugin.effect(store, Plugin.dependencies({ db }), function*() {
    yield* db
    yield* Effect.addFinalizer(() => Effect.sync(() => order.push("store")))
    return "store"
  })
  const consumer = Plugin.gen(Plugin.dependencies({ store }), function*() {
    yield* store
    yield* Effect.addFinalizer(() =>
      Instance.dispose(owner).pipe(Effect.tap(() => Effect.sync(() => order.push("consumer"))))
    )
  })
  await Effect.runPromise(
    Effect.gen(function*() {
      const root = yield* Instance.use(Plugin.mergeAll(consumer, storage, database))
      const [first] = yield* root.children
      yield* first!.states.pipe(Stream.filter((state) => state.status === "Active"), Stream.runHead)
      yield* Instance.dispose(root)
      expect(order).toEqual(["consumer", "store", "db"])
    }).pipe(Effect.provide(Registry.layer))
  )
})
