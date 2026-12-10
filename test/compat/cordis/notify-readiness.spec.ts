import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { withRoot } from "./harness.ts"

test("notify suspends active consumers until the service check passes again", async () => {
  await withRoot(async (root) => {
    let ready = true
    let loads = 0
    let cleanups = 0
    root.reflect.provide("db", {}, () => ready)
    const first = root.inject(["db"], () => {
      loads++
      return () => {
        cleanups++
      }
    })
    await first.await()
    expect(loads).toBe(1)

    ready = false
    root.reflect.notify(["db"])
    const second = root.inject(["db"], () => {
      loads++
    })
    await Effect.runPromise(first.states.pipe(
      Stream.filter((state) => state.status === "Pending"),
      Stream.take(1),
      Stream.runDrain,
      Effect.timeout("2 seconds")
    ))
    await second.await()
    expect(Effect.runSync(second.status)).toBe("Pending")
    expect(cleanups).toBe(1)
    expect(loads).toBe(1)

    ready = true
    root.reflect.notify(["db"])
    await Promise.all([first.await(), second.await()])
    root.reflect.notify(["db"])
    await Promise.all([first.await(), second.await()])
    expect(loads).toBe(3)
    expect(cleanups).toBe(1)
  })
})
