import { expect, test } from "bun:test"
import { withRoot } from "../compat/cordis/harness.ts"

test("unloading waits for cleanup already running after synchronous setup failed", async () => {
  await withRoot(async (root) => {
    const mounted = await root.plugin(() => {})
    const release = Promise.withResolvers<void>()
    const order: Array<string> = []
    mounted.ctx.effect(() => () => {
      order.push("earlier")
    })
    expect(() =>
      mounted.ctx.effect(function*() {
        yield async () => {
          order.push("started")
          await release.promise
          order.push("finished")
        }
        throw new Error("setup failed")
      })
    ).toThrow("setup failed")
    expect(order).toEqual(["started"])
    const entered = Promise.withResolvers<void>()
    mounted.ctx.effect(() => () => entered.resolve())
    const unloading = mounted.dispose().then(() => {
      order.push("disposed")
    })
    await entered.promise
    release.resolve()
    await unloading
    expect(order).toEqual(["started", "finished", "earlier", "disposed"])
  })
})

for (const mode of ["sync", "async"] as const) {
  test(`${mode} setup rollback can request its own unload without waiting on itself`, async () => {
    await withRoot(async (root) => {
      const mounted = await root.plugin(() => {})
      let cleaned = 0
      const dispose = async () => {
        await mounted.dispose()
        cleaned++
      }
      const setup = async () => {
        await mounted.ctx.effect(
          mode === "sync"
            ? function*() {
              yield dispose
              throw new Error("setup failed")
            }
            : async function*() {
              yield dispose
              throw new Error("setup failed")
            }
        )
      }
      await expect(setup()).rejects.toThrow("setup failed")
      await mounted.dispose()
      expect(cleaned).toBe(1)
    })
  })

  test(`${mode} generator cleans up its return value before its earlier yields`, async () => {
    await withRoot(async (root) => {
      const mounted = await root.plugin(() => {})
      const order: Array<string> = []
      const first = () => {
        order.push("yield")
      }
      const last = () => {
        order.push("return")
      }
      const stop = mounted.ctx.effect(
        mode === "sync"
          ? function*() {
            yield first
            return last
          }
          : async function*() {
            yield first
            return last
          }
      )
      await stop
      await stop()
      await mounted.dispose()
      expect(order).toEqual(["return", "yield"])
    })
  })
}
