import { withRoot } from "../../test/compat/cordis/harness.ts"
import { check } from "./check.ts"

await withRoot(async (root) => {
  let count = 0
  function ordinary() {
    return () => {
      count++
    }
  }
  const mounted = await root.plugin(ordinary)
  await mounted.dispose()
  check("D1", 1, count)
})

await withRoot(async (root) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const returned = Promise.withResolvers<void>()
  let count = 0
  const mount = root.plugin(async () => {
    started.resolve()
    await release.promise
    returned.resolve()
    return () => {
      count++
    }
  })
  await started.promise
  const closing = mount.dispose()
  await Promise.race([closing, Bun.sleep(100)])
  release.resolve()
  await Promise.all([returned.promise, closing])
  await Bun.sleep(10)
  check("D2", 1, count)
})

await withRoot(async (root) => {
  const allow = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  const order: string[] = []
  const mount = await root.plugin(() => {})
  mount.ctx.effect(async function*() {
    try {
      await allow.promise
      yield () => {
        order.push("closed")
      }
      order.push("continued")
      await unblock.promise
    } finally {
      order.push("finally")
    }
  })
  const closing = mount.dispose()
  await Bun.sleep(10)
  allow.resolve()
  await Promise.race([closing, Bun.sleep(100)])
  check("D3", ["finally", "closed"], order)
  unblock.resolve()
  await closing
})

await withRoot(async (root) => {
  const order: string[] = []
  try {
    const stop = root.effect(() => [() => {
      order.push("first")
    }, () => {
      order.push("second")
    }])
    await stop()
  } catch (error) {
    order.push(String(error))
  }
  check("D4", ["second", "first"], order)
})

await withRoot(async (root) => {
  const mount = await root.plugin(() => {})
  let count = 0
  const stop = await mount.ctx.effect(async () => () => {
    count++
  })
  const leaked = mount.leak(stop)
  await mount.dispose()
  const afterUnload = count
  await stop()
  check("D5", [true, 0, 1], [leaked, afterUnload, count])
})
