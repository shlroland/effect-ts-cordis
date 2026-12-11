import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Scheduler, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

const db = Plugin.service("db")<string>()
const client = Plugin.service("client")<string>()

test("a failed provider interrupts the wait for an earlier dependent", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const consumer = Plugin.effect(client, [db], function*() {
        return yield* db
      })
      const provider = Plugin.effect(db, function*() {
        return yield* Effect.fail("unavailable")
      })
      const launch = yield* App.launch(Plugin.merge(consumer, provider), { within: "1 minute" }).pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* TestClock.adjust("1 second")
      expect(launch.pollUnsafe()?._tag).toBe("Success")
      expect(yield* Fiber.join(launch)).toMatchObject({ _tag: "ChildFailed", name: "db", status: "Failed" })
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  )
})

for (const duringMount of [true, false]) {
  test(`a disposed graph node fails launch, disposed during mount = ${duringMount}`, async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const started = yield* Deferred.make<Instance.Instance>()
        const lastStarted = yield* Deferred.make<void>()
        const waiting = Plugin.effect(client, [db], function*() {
          return yield* db
        })
        const other = Plugin.effect(Plugin.service("other")<number>(), function*() {
          yield* Deferred.succeed(started, yield* Instance.Current)
          return 1
        })
        const rest = Array.from({ length: 15 }, () => Plugin.gen(function*() {}))
        const last = Plugin.gen(function*() {
          yield* Deferred.succeed(lastStarted, undefined)
        })
        const launch = yield* App.launch(Plugin.mergeAll(waiting, other, ...rest, last), { within: "1 minute" }).pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, 6),
          Effect.flip,
          Effect.forkChild
        )
        const instance = yield* Deferred.await(started)
        if (!duringMount) yield* Deferred.await(lastStarted)
        expect(yield* Deferred.isDone(lastStarted)).toBe(!duringMount)
        yield* Instance.dispose(instance)
        yield* Deferred.await(lastStarted)
        // The launch timeout cannot expire while the test clock is paused.
        const error = yield* Fiber.join(launch).pipe(Effect.timeout("2 seconds"), TestClock.withLive)
        expect(error).toMatchObject({ _tag: "ChildFailed", name: "other", status: "Disposed" })
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )
  })
}

for (const restore of [false, true]) {
  test(`launch waits for an earlier child to regain its dependency, restore = ${restore}`, async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const ready = yield* Deferred.make<{ consumer: Instance.Instance; registry: Registry.Registry }>()
        const finish = yield* Deferred.make<void>()
        const tail = yield* Deferred.make<Instance.Instance>()
        const provider = Plugin.effect(db, function*() {
          return "original"
        })
        const consumer = Plugin.effect(client, Plugin.dependencies({ db }), function*($) {
          yield* Deferred.succeed(ready, { consumer: yield* Instance.Current, registry: yield* Registry.Registry })
          return yield* $.db
        })
        const last = Plugin.gen(function*() {
          yield* Deferred.succeed(tail, yield* Instance.Current)
          yield* Deferred.await(finish)
        })
        const launch = yield* App.launch(Plugin.mergeAll(provider, consumer, last), { within: "1 minute" }).pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
          Effect.forkChild
        )
        const mounted = yield* Deferred.await(ready)
        const lastChild = yield* Deferred.await(tail)
        yield* mounted.consumer.states.pipe(Stream.filter(({ status }) => status === "Active"), Stream.runHead)
        yield* mounted.registry.unregister(db)
        yield* mounted.consumer.states.pipe(Stream.filter(({ status }) => status === "Pending"), Stream.runHead)
        yield* Deferred.succeed(finish, undefined)
        yield* lastChild.states.pipe(Stream.filter(({ status }) => status === "Active"), Stream.runHead)
        yield* TestClock.adjust("1 second")
        expect(launch.pollUnsafe()?._tag).toBeUndefined()

        if (restore) {
          yield* mounted.registry.provide(db, "restored")
          const launched = yield* Fiber.join(launch)
          const children = yield* launched.root.children
          expect(yield* Effect.forEach(children, (child) => child.status)).toEqual(["Active", "Active", "Active"])
          expect(yield* launched.registry.get(client)).toBe("restored")
        } else {
          yield* TestClock.adjust("1 minute")
          expect(yield* Effect.flip(Fiber.join(launch))).toMatchObject({ _tag: "LaunchTimeout", name: "client" })
        }
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )
  })
}

test("successive children each receive the configured timeout", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const first = Plugin.effect(db, function*() {
        yield* Effect.sleep("8 seconds")
        return "connected"
      })
      const second = Plugin.effect(client, [db], function*() {
        yield* Effect.sleep("8 seconds")
        return yield* db
      })
      const launch = yield* Effect.forkChild(App.launch(Plugin.merge(first, second), { within: "10 seconds" }))
      yield* TestClock.adjust("16 seconds")
      const launched = yield* Fiber.join(launch)
      expect(yield* launched.registry.get(client)).toBe("connected")
      expect(yield* launched.root.status).toBe("Pending")
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  )
})
