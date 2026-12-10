import { expect, test } from "bun:test"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import { withRoot } from "./harness.ts"

test("Loading checks the generation actually injected into the consumer", async () => {
  await withRoot(async (root) => {
    const loads: Array<string> = []
    const consumer = root.inject(["db"], (ctx) => {
      loads.push((ctx as typeof ctx & { db: { version: string } }).db.version)
    })
    let replaced = false
    let ready = false
    root.on("internal/status", (current) => {
      if (!replaced && current === Object.getPrototypeOf(consumer) && current.state === FiberState.LOADING) {
        replaced = true
        root.reflect.provide("db", { version: "v2" }, () => ready)
      }
    })
    root.provide("db", { version: "v1" })
    await consumer.await()
    expect(replaced).toBe(true)
    expect(loads).toEqual([])
    expect(consumer.state).toBe(FiberState.PENDING)
    ready = true
    root.reflect.notify(["db"])
    await consumer.await()
    expect(loads).toEqual(["v2"])
    expect(consumer.state).toBe(FiberState.ACTIVE)
  })
})
