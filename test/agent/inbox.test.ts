import { makeInbox } from "@etsc/agent-runtime"
import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"

test("pending messages can be edited, moved between targets and withdrawn before admission", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const inbox = yield* makeInbox
    const first = yield* inbox.enqueue("first", "next-turn")
    const second = yield* inbox.enqueue("second", "next-turn")
    const steering = yield* inbox.enqueue("steering", "next-step")

    expect(yield* inbox.move(second.id, "next-step")).toBe(true)
    expect(yield* inbox.update(second.id, "edited")).toBe(true)
    expect(yield* inbox.claim("next-step", "all")).toEqual([
      steering,
      { ...second, text: "edited", target: "next-step" }
    ])
    expect(yield* inbox.move(second.id, "next-turn")).toBe(false)
    expect(yield* inbox.update(second.id, "too late")).toBe(false)
    expect(yield* inbox.remove(first.id)).toEqual(first)
    expect(yield* inbox.remove(first.id)).toBeUndefined()
    expect(yield* inbox.list).toEqual([])
  }))
})

test("inbox wakes a waiting consumer and preserves messages across coalesced notifications", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const inbox = yield* makeInbox
    const other = yield* makeInbox
    const waiter = yield* Effect.forkChild(inbox.awaitChange)
    const first = yield* inbox.enqueue("first", "next-turn")
    yield* Fiber.join(waiter)
    const second = yield* inbox.enqueue("second", "next-turn")
    const third = yield* inbox.enqueue("third", "next-turn")
    yield* inbox.awaitChange

    expect(yield* inbox.claim("next-turn")).toEqual([first])
    expect(yield* inbox.claim("next-turn")).toEqual([second])
    expect(yield* inbox.clear("next-step")).toEqual([])
    expect(yield* inbox.clear()).toEqual([third])
    expect(yield* inbox.list).toEqual([])
    expect(yield* other.list).toEqual([])
  }))
})

test("moving and claiming concurrently can admit a message only once", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const inbox = yield* makeInbox
    const message = yield* inbox.enqueue("pending", "next-turn")
    const [moved, claimed] = yield* Effect.all([
      inbox.move(message.id, "next-step"),
      inbox.claim("next-turn")
    ], { concurrency: "unbounded" })
    const steered = yield* inbox.claim("next-step", "all")

    expect([...claimed, ...steered].map(({ id }) => id)).toEqual([message.id])
    expect(moved).toBe(steered.length === 1)
    expect(yield* inbox.list).toEqual([])
  }))
})
