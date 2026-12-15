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

for (const close of ["manual", "owner"] as const) {
  test(`a disposer can await itself while an independent caller still joins it (${close})`, () =>
    withRoot(async (root) => {
      const mount = await root.plugin(() => {})
      const returned = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const order: Array<string> = []
      const stop: () => void | PromiseLike<void> = mount.ctx.effect(() => async () => {
        order.push("entered")
        await Promise.resolve()
        await stop()
        returned.resolve()
        await release.promise
        order.push("finished")
      })
      const closing = close === "manual" ? stop() : mount.dispose()
      await returned.promise
      const outside = Promise.resolve(stop()).then(() => order.push("outside"))
      await Bun.sleep(0)
      expect(order).toEqual(["entered"])
      release.resolve()
      await Promise.all([closing, outside])
      expect(order).toEqual(["entered", "finished", "outside"])
    }))
}

test("nested disposers may close each other without skipping a sibling", () =>
  withRoot(async (root) => {
    const order: Array<string> = []
    const a: () => void | PromiseLike<void> = root.effect(() => async () => {
      order.push("a")
      await b()
      order.push("end a")
    })
    const b = root.effect(() => async () => {
      order.push("b")
      await a()
      order.push("end b")
    })
    await a()
    expect(order).toEqual(["a", "b", "end b", "end a"])
  }))

test("unload runs an async generator's entire finally block including yielded and returned disposers", () =>
  withRoot(async (root) => {
    const mount = await root.plugin(() => {})
    const gate = Promise.withResolvers<void>()
    const order: Array<string> = []
    const release = (item: string) => () => {
      order.push(item)
    }
    mount.ctx.effect(async function*() {
      try {
        await gate.promise
        yield release("active")
        order.push("outdated")
      } finally {
        yield release("finally")
        await Promise.resolve()
        order.push("finished")
        // oxlint-disable-next-line no-unsafe-finally -- exercise the return value produced by iterator.return().
        return release("returned")
      }
    })
    const disposed = mount.dispose()
    gate.resolve()
    await disposed
    expect(order).toEqual(["finished", "returned", "finally", "active"])
  }))

for (const mode of ["withdraw", "consumer", "root", "transitive"] as const) {
  test(`withdrawal joins the consumer's cleanup unless called from it (${mode})`, () =>
    withRoot(async (root) => {
      const withdraw = root.provide("db", "live")
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const order: Array<string> = []
      if (mode === "transitive") {
        await root.inject(["db"], (ctx) => {
          ctx.provide("proxy", true)
        })
      }
      const consumer = await root.inject([mode === "transitive" ? "proxy" : "db"], () => async () => {
        await Promise.resolve()
        await withdraw()
        order.push("reentered")
        entered.resolve()
        await release.promise
        order.push("finished")
      })
      const close = mode === "root" ? root.fiber.dispose() : mode === "consumer" ? consumer.dispose() : withdraw()
      await entered.promise
      const external = withdraw().then(() => {
        order.push("outside")
      })
      await Bun.sleep(0)
      expect(order).toEqual(["reentered"])
      release.resolve()
      await Promise.all([close, external])
      expect(order).toEqual(["reentered", "finished", "outside"])
      expect(root.get("db")).toBeUndefined()
    }))
}
