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

test("notify only rechecks consumers selected by service, realm and custom filters", () =>
  withRoot(async (root) => {
    let ready = true
    let checks = 0
    let cleanups = 0
    root.reflect.provide("db", {}, () => {
      checks++
      return ready
    })
    const mount = await root.inject(["db"], () => () => {
      cleanups++
    })
    await Bun.sleep(10)
    checks = 0
    ready = false
    root.reflect.notify(["other"])
    root.reflect.notify(["db"], () => false)
    root.isolate("db", "blue").reflect.notify(["db"])
    await Bun.sleep(20)
    expect(checks).toBe(0)
    expect(cleanups).toBe(0)
    expect(Effect.runSync(mount.status)).toBe("Active")
    root.reflect.notify(["db"], (ctx, name) => ctx.fiber === mount && name === "db")
    await Effect.runPromise(mount.states.pipe(
      Stream.filter((state) => state.status === "Pending"),
      Stream.runHead,
      Effect.timeout("2 seconds")
    ))
    expect(cleanups).toBe(1)
    ready = true
    root.reflect.notify(["db"], () => false)
    await Bun.sleep(10)
    expect(Effect.runSync(mount.status)).toBe("Pending")
    root.reflect.notify(["db"])
    await mount.await()
    expect(Effect.runSync(mount.status)).toBe("Active")
  }))

test("activation after a selective notification does not wake an excluded consumer of the same service", () =>
  withRoot(async (root) => {
    let ready = false
    root.reflect.provide("db", {}, () => ready)
    const a = await root.inject(["db"], () => {})
    const b = await root.inject(["db"], () => {})
    ready = true
    root.reflect.notify(["db"], (ctx) => ctx.fiber === a)
    await Effect.runPromise(
      a.states.pipe(Stream.filter((s) => s.status === "Active"), Stream.runHead, Effect.timeout("1 second"))
    )
    await Bun.sleep(10)
    expect(Effect.runSync(b.status)).toBe("Pending")
    root.reflect.notify(["db"])
    await Effect.runPromise(
      b.states.pipe(Stream.filter((s) => s.status === "Active"), Stream.runHead, Effect.timeout("1 second"))
    )
  }))
