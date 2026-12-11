import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Scheduler, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"

test("competing transitions to Loading publish one change", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      const changes: Array<string> = []
      Instance.tapStatus(instance, (from, to) => changes.push(`${from}->${to}`))
      const outcomes = yield* Effect.all([
        Effect.exit(instance.transition("Loading")),
        Effect.exit(instance.transition("Loading"))
      ], { concurrency: "unbounded" })

      expect(outcomes.map((exit) => exit._tag).toSorted()).toEqual(["Failure", "Success"])
      expect(changes).toEqual(["Pending->Loading"])
      expect(yield* instance.status).toBe("Loading")
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 6))
  )
})

test("Disposed stays terminal when a transition races disposal", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      const changes: Array<string> = []
      Instance.tapStatus(instance, (_from, to) => changes.push(to))
      const disposal = yield* Effect.forkChild(Instance.dispose(instance))
      for (let turn = 0; turn < 6; turn++) yield* Effect.yieldNow
      yield* Effect.exit(instance.transition("Loading"))
      yield* Fiber.join(disposal)

      expect(changes.at(-1)).toBe("Disposed")
      expect(yield* instance.status).toBe("Disposed")
      yield* Instance.dispose(instance)
      expect(yield* instance.status).toBe("Disposed")
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
  )
})

test("concurrent legal transitions publish the same order to taps and subscribers", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      const changes: Array<Instance.InstanceLifecycleEvent> = []
      Instance.tapStatus(instance, (from, to) => {
        expect(Effect.runSync(instance.status)).toBe(to)
        changes.push({ _tag: "StatusChanged", from, to })
      })
      yield* Effect.all([instance.transition("Loading"), instance.transition("Failed")], { concurrency: "unbounded" })

      const events = yield* instance.lifecycle.pipe(Stream.take(3), Stream.runCollect)
      expect(events).toEqual([{ _tag: "Created" }, ...changes])
      const last = yield* instance.status
      const first = last === "Failed" ? "Loading" : "Failed"
      expect(changes).toEqual([
        { _tag: "StatusChanged", from: "Pending", to: first },
        { _tag: "StatusChanged", from: first, to: last }
      ])
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
  )
})

test("a synchronous status tap can transition the same instance", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const instance = yield* Instance.make({ name: "bot" })
    Instance.tapStatus(instance, (_from, to) => {
      if (to === "Loading") Effect.runSync(instance.transition("Active"))
    })
    yield* instance.transition("Loading")
    expect(yield* instance.status).toBe("Active")
    expect(yield* instance.lifecycle.pipe(Stream.take(3), Stream.runCollect)).toEqual([
      { _tag: "Created" },
      { _tag: "StatusChanged", from: "Pending", to: "Loading" },
      { _tag: "StatusChanged", from: "Loading", to: "Active" }
    ])
  }))
})

test("a state subscriber can transition again after every tap has seen the current status", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const instance = yield* Instance.make({ name: "bot" })
    const listening = yield* Deferred.make<void>()
    const taps: Array<string> = []
    Instance.tapStatus(instance, (from, to) => taps.push(`${from}->${to}:${Effect.runSync(instance.status)}`))
    yield* Effect.forkChild(instance.states.pipe(Stream.runForEach(({ status }) => {
      if (status === "Pending") return Deferred.succeed(listening, undefined)
      if (status === "Loading") return instance.transition("Active")
      return Effect.void
    })))
    yield* Deferred.await(listening)
    yield* Effect.yieldNow
    yield* instance.transition("Loading")

    expect(yield* instance.lifecycle.pipe(Stream.take(3), Stream.runCollect)).toEqual([
      { _tag: "Created" },
      { _tag: "StatusChanged", from: "Pending", to: "Loading" },
      { _tag: "StatusChanged", from: "Loading", to: "Active" }
    ])
    expect(taps).toEqual(["Pending->Loading:Loading", "Loading->Active:Active"])
  }))
})

test("a second tap observes the current state before a reentrant transition takes effect", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const instance = yield* Instance.make({ name: "bot" })
    const changes: Array<string> = []
    Instance.tapStatus(instance, (_from, to) => {
      if (to === "Loading") Effect.runSync(instance.transition("Active"))
    })
    Instance.tapStatus(instance, (from, to) => changes.push(`${from}->${to}:${Effect.runSync(instance.status)}`))
    yield* instance.transition("Loading")
    expect(changes).toEqual(["Pending->Loading:Loading", "Loading->Active:Active"])
  }))
})

test("a tap can catch a nested transition error and let the remaining taps observe the change", () => {
  const instance = Effect.runSync(Instance.make({ name: "bot" }))
  const error = new Error("observer failed")
  const changes: Array<[Instance.InstanceStatus, Instance.InstanceStatus]> = []
  Instance.tapStatus(instance, (_from, to) => {
    if (to === "Loading") expect(() => Effect.runSync(instance.transition("Active"))).toThrow(error)
  })
  Instance.tapStatus(instance, () => {
    throw error
  })
  Instance.tapStatus(instance, (from, to) => changes.push([from, to]))

  Effect.runSync(instance.transition("Loading"))

  expect(changes).toEqual([["Pending", "Loading"]])
})
