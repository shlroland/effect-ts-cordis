import { Events as CoreEvents } from "@etsc/core"
import { EventFeed, Events, SubscriptionRef } from "@etsc/event"
import { expect, test } from "bun:test"
import { Effect, Exit, Fiber, Queue, Scope, Stream } from "effect"

test("the event package exposes the same hooks as core and the current state on subscription", () =>
  Effect.runPromise(Effect.gen(function*() {
    expect(Events.Events).toBe(CoreEvents.Events)
    expect(Events.make).toBe(CoreEvents.make)
    const ref = yield* SubscriptionRef.make(1)
    yield* SubscriptionRef.set(ref, 2)
    expect(yield* Stream.runCollect(Stream.take(SubscriptionRef.changes(ref), 1))).toEqual([2])
  })))

test("subscriptions start immediately, see no replay and drain in order on close", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const feed = yield* EventFeed.make<number>({ capacity: 3 })
    const first = yield* feed.subscribe
    yield* feed.publish(1)
    const second = yield* feed.subscribe
    yield* feed.publish(2)
    yield* feed.publish(3)
    yield* feed.close
    yield* feed.close
    yield* feed.publish(4)
    expect(yield* Stream.runCollect(first)).toEqual([1, 2, 3])
    expect(yield* Stream.runCollect(second)).toEqual([2, 3])
    expect(yield* Stream.runCollect(yield* feed.subscribe)).toEqual([])
  }))))

test("overflow fails only the stalled subscriber and allows a fresh subscription", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const feed = yield* EventFeed.make<number>({ capacity: 1 })
    const slow = yield* feed.open
    yield* slow.check
    const fast = yield* feed.subscribe
    const received = yield* Queue.unbounded<number>()
    const reader = yield* Effect.forkScoped(Stream.runForEach(fast, (n) => Queue.offer(received, n)))
    for (const n of [1, 2, 3]) {
      yield* feed.publish(n)
      expect(yield* Queue.take(received)).toBe(n)
    }
    const failure = yield* Effect.flip(Stream.runForEach(slow.events, () => Effect.die("stale event")))
    expect(failure).toBeInstanceOf(EventFeed.OverflowError)
    expect(failure.capacity).toBe(1)
    expect(yield* Effect.flip(slow.check)).toBe(failure)
    const fresh = yield* feed.subscribe
    yield* feed.publish(4)
    yield* feed.close
    yield* Fiber.join(reader)
    expect(yield* Queue.take(received)).toBe(4)
    expect(yield* Stream.runCollect(fresh)).toEqual([4])
  }))))

test("subscriber scope discards its buffer and owner scope ends remaining streams", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const owner = yield* Scope.fork(yield* Effect.scope)
    const feed = yield* EventFeed.make<number>({ capacity: 2 }).pipe(Scope.provide(owner))
    const connection = yield* Scope.fork(yield* Effect.scope)
    const detached = yield* feed.subscribe.pipe(Scope.provide(connection))
    const live = yield* feed.subscribe
    yield* feed.publish(1)
    yield* Scope.close(connection, Exit.void)
    yield* feed.publish(2)
    expect(yield* Stream.runCollect(detached)).toEqual([])
    yield* Scope.close(owner, Exit.void)
    expect(yield* Stream.runCollect(live)).toEqual([1, 2])
  }))))

test("concurrent publishers produce the same order for every subscriber", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const feed = yield* EventFeed.make<number>({ capacity: 32 })
    const left = yield* feed.subscribe
    const right = yield* feed.subscribe
    const input = Array.from({ length: 32 }, (_, n) => n)
    yield* Effect.forEach(input, feed.publish, { concurrency: "unbounded", discard: true })
    yield* feed.close
    const events = yield* Stream.runCollect(left)
    expect(yield* Stream.runCollect(right)).toEqual(events)
    expect([...events].sort((a, b) => a - b)).toEqual(input)
  }))))
