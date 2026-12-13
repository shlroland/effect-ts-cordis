import { expect, test } from "bun:test"
import { withRoot } from "../compat/cordis/harness.ts"

test("effect accepts an array of disposers and releases them once in reverse order", async () => {
  await withRoot(async (root) => {
    const order: Array<string> = []
    const mount = await root.plugin(() => {})
    const stop = mount.ctx.effect(() => [
      () => {
        order.push("first")
      },
      () => {
        order.push("second")
      }
    ])
    await stop()
    expect(order).toEqual(["second", "first"])
    await mount.dispose()
    expect(order).toEqual(["second", "first"])
  })
})

for (const timing of ["at unload", "during another cleanup", "during generator cleanup"] as const) {
  test(`unloading stops a pending async generator after its in-flight yield (${timing})`, async () => {
    await withRoot(async (root) => {
      const mount = await root.plugin(() => {})
      const allowYield = Promise.withResolvers<void>()
      const order: Array<string> = []
      const ready = mount.ctx.effect(async function*() {
        try {
          await allowYield.promise
          yield () => {
            order.push("closed")
          }
          order.push("continued")
        } finally {
          order.push("finally")
        }
      })
      if (timing === "during another cleanup") {
        mount.ctx.effect(() => async () => {
          allowYield.resolve()
          await ready
        })
      } else if (timing === "during generator cleanup") {
        mount.ctx.effect(() => () => allowYield.resolve())
      }
      const closing = mount.dispose()
      if (timing === "at unload") allowYield.resolve()
      await closing
      expect(order).toEqual(["finally", "closed"])
    })
  })
}

test("dependency withdrawal stops a generator whose pending yield finishes during child cleanup", async () => {
  await withRoot(async (root) => {
    const withdraw = root.provide("db", "ready")
    const parent = await root.inject(["db"], () => {})
    const allowYield = Promise.withResolvers<void>()
    const order: Array<string> = []
    const ready = parent.ctx.effect(async function*() {
      await allowYield.promise
      yield () => {
        order.push("closed")
      }
      order.push("continued")
    })
    await parent.ctx.plugin(() => async () => {
      allowYield.resolve()
      await ready
    })
    await withdraw()
    expect(order).toEqual(["closed"])
  })
})

test("a plugin can finish after unload and still release its returned resource once", async () => {
  await withRoot(async (root) => {
    const started = Promise.withResolvers<void>()
    const result = Promise.withResolvers<() => Promise<void>>()
    const closed = Promise.withResolvers<void>()
    let calls = 0
    const mount = root.plugin(() => {
      started.resolve()
      return result.promise
    })
    await started.promise
    await mount.dispose()
    result.resolve(async () => {
      await Promise.resolve()
      calls++
      closed.resolve()
    })
    await closed.promise
    await mount.dispose()
    expect(calls).toBe(1)
  })
})
