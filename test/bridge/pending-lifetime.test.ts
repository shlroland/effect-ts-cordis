import { Cordis } from "@etsc/core"
import { expect, test } from "bun:test"
import { type CompatContext, withRoot } from "../compat/cordis/harness.ts"

test("a context captured while pending registers resources on the current activation", () =>
  withRoot(async (root) => {
    let generation = 0
    const handle = root.plugin({
      inject: ["gate"],
      apply(ctx: CompatContext) {
        ctx.provide("generation", ++generation)
      }
    })
    await handle.await()
    const pending = handle.ctx
    expect(generation).toBe(0)
    root.provide("gate", true)
    const mounted = await handle

    const cleaned: Array<number> = []
    const heard: Array<number> = []
    for (const round of [1, 2]) {
      expect(root.get("generation")).toBe(round)
      pending.set("generation", round * 10)
      pending.provide("temporary", round)
      pending.effect(() => () => {
        cleaned.push(round)
      })
      pending.on("probe", () => {
        heard.push(round)
      })
      await pending.plugin((ctx) => {
        ctx.provide("child", round)
      })

      root.emit("probe")
      expect(root.get("generation")).toBe(round * 10)
      expect(root.get("temporary")).toBe(round)
      expect(root.get("child")).toBe(round)
      expect(heard).toHaveLength(round)
      expect(cleaned).toHaveLength(round - 1)

      await mounted.restart()
      root.emit("probe")
      expect({
        cleaned,
        heard,
        temporary: root.get("temporary"),
        child: root.get("child")
      }).toEqual({
        cleaned: round === 1 ? [1] : [1, 2],
        heard: round === 1 ? [1] : [1, 2],
        temporary: undefined,
        child: undefined
      })
    }
    await mounted.dispose()
    expect(cleaned).toEqual([1, 2])
  }))

for (const activate of [false, true]) {
  test(`pending resources close once on ${activate ? "first restart" : "disposal without activation"}`, () =>
    withRoot(async (root) => {
      const handle = root.plugin({ inject: ["gate"], apply() {} })
      await handle.await()
      const pending = handle.ctx
      const order: Array<string> = []
      pending.effect(() => () => {
        order.push("cleanup")
      })
      pending.on("probe", () => {
        order.push("event")
      })
      pending.provide("early", 1)
      if (activate) {
        root.provide("gate", true)
        const mounted = await handle
        root.emit("probe")
        expect(root.get("early")).toBe(1)
        await mounted.restart()
      } else {
        root.emit("probe")
        await handle.dispose()
      }
      root.emit("probe")
      expect(order).toEqual(["event", "cleanup"])
      expect(root.get("early")).toBeUndefined()
      await handle.dispose()
      expect(order).toEqual(["event", "cleanup"])
    }))
}

test("the pending handle can register cleanup from each Loading notification", () =>
  withRoot(async (root) => {
    const order: Array<string> = []
    const mount = root.plugin({
      inject: ["gate"],
      apply() {
        order.push("apply")
      }
    })
    await mount.await()
    const pending = mount.ctx
    root.on("internal/status", (fiber) => {
      if (fiber !== pending.fiber || fiber.state !== Cordis.FiberState.LOADING) return
      pending.effect(() => {
        order.push("loading")
        return () => {
          order.push("cleanup")
        }
      })
    })
    root.provide("gate", true)
    await mount
    await mount.restart()
    await mount.dispose()
    expect(order).toEqual(["loading", "apply", "cleanup", "loading", "apply", "cleanup"])
  }))
