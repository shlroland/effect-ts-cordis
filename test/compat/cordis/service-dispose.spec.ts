/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/service-dispose.spec.ts
 * Compat C2b — L-Unload: await dependents before provider effect dispose.
 */
import { describe, expect, mock, test } from "bun:test"
import { Effect } from "effect"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import * as Instance from "../../../packages/core/src/engine/Instance.ts"
import * as Registry from "../../../packages/core/src/engine/Registry.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"

const setImmediate = () => new Promise<void>((r) => setTimeout(r, 0))

function fixture() {
  const timeline: Array<string> = []
  const gate = Promise.withResolvers<void>()
  let closed = false
  class Provider extends Service {
    constructor(ctx: CompatContext) {
      super(ctx, "foo")
    }
    *[Service.init]() {
      closed = false
      yield () => {
        closed = true
        timeline.push("provider closed")
      }
    }
    read() {
      timeline.push(`consumer read: ${closed ? "closed" : "open"}`)
    }
  }
  return { Provider, gate, timeline, isClosed: () => closed }
}

describe("Service dispose", () => {
  test("releases an injected binding after providing the same name in another realm", async () => {
    for (const action of ["consumer", "provider", "root"] as const) {
      const root = await createRoot()
      try {
        const provider = await root.use(
          ((ctx: CompatContext) => {
            ctx.provide("foo", { value: 1 })
          }) as any
        ) as CompatFiber
        const consumer = await root.inject(
          ["foo"],
          ((ctx: CompatContext) => {
            ctx.isolate("foo").provide("foo", { outer: (ctx as any).foo })
          }) as any
        ) as CompatFiber
        const task = action === "root"
          ? root.fiber.dispose()
          : action === "provider"
          ? provider.dispose()
          : consumer.dispose().then(() => provider.dispose())
        await task
      } finally {
        await destroyRoot(root).catch(() => undefined)
      }
    }
  })

  test("waits for a disposing consumer that has already left the registry", async () => {
    const root = await createRoot()
    try {
      const gate = Promise.withResolvers<void>()
      const timeline: Array<string> = []
      const provider = await root.use((() => {}) as any) as CompatFiber
      const withdraw = (provider as any).ctx.provide("foo", {})
      const consumer = await root.inject(
        ["foo"],
        (() => async () => {
          await gate.promise
          timeline.push("consumer finished")
        }) as any
      ) as CompatFiber
      const disposing = consumer.dispose()
      let withdrawn = false
      const withdrawing = Promise.resolve(withdraw()).then(() => {
        withdrawn = true
        timeline.push("withdraw completed")
      })
      await setImmediate()
      const withdrawnDuringCleanup = withdrawn
      gate.resolve()
      await Promise.all([disposing, withdrawing])
      expect(withdrawnDuringCleanup).toBe(false)
      expect(timeline).toEqual(["consumer finished", "withdraw completed"])
    } finally {
      await destroyRoot(root)
    }
  })

  test("withdraws one binding without waiting for another binding from the same provider", async () => {
    const root = await createRoot()
    try {
      const gate = Promise.withResolvers<void>()
      const provider = await root.use((() => {}) as any) as CompatFiber
      const withdraw = (provider as any).ctx.provide("foo", {})
      ;(provider as any).ctx.provide("bar", {})
      const first = await root.inject(["foo"], (() => {}) as any) as CompatFiber
      const second = await root.inject(
        ["bar"],
        (() => async () => {
          await gate.promise
        }) as any
      ) as CompatFiber
      const disposing = second.dispose()
      let withdrawn = false
      const withdrawing = Promise.resolve(withdraw()).then(() => {
        withdrawn = true
      })
      await setImmediate()
      const withdrawnDuringOtherCleanup = withdrawn
      gate.resolve()
      await Promise.all([disposing, withdrawing])
      expect(withdrawnDuringOtherCleanup).toBe(true)
      await first.dispose()
    } finally {
      await destroyRoot(root)
    }
  })

  test("retains provider init disposers until consumer drain finishes", async () => {
    const root = await createRoot()
    try {
      const timeline: Array<string> = []
      const gate = Promise.withResolvers<void>()
      let closed = false
      class Provider extends Service {
        constructor(ctx: CompatContext) {
          super(ctx, "foo")
        }
        *[Service.init]() {
          closed = false
          yield () => {
            closed = true
            timeline.push("provider closed")
          }
        }
        read() {
          timeline.push(`consumer read: ${closed ? "closed" : "open"}`)
        }
      }
      const provider = await root.use(Provider) as CompatFiber
      await root.inject(
        ["foo"],
        ((ctx: CompatContext) => {
          ctx.effect(() => async () => {
            await gate.promise
            ;(ctx as any).foo.read()
          })
        }) as any
      )
      const task = provider.dispose()
      await setImmediate()
      const closedDuringDrain = closed
      gate.resolve()
      await task
      expect(closedDuringDrain).toBe(false)
      expect(timeline).toEqual(["consumer read: open", "provider closed"])
    } finally {
      await destroyRoot(root)
    }
  })

  test("keeps provider listeners alive through the final consumer event", async () => {
    const root = await createRoot()
    const received = mock(() => undefined)
    try {
      await root.use(
        ((ctx: CompatContext) => {
          ctx.provide("foo", {})
          ctx.on("custom-event", received)
        }) as any
      )
      await root.inject(
        ["foo"],
        ((ctx: CompatContext) => async () => {
          await setImmediate()
          ctx.emit("custom-event")
        }) as any
      )
    } finally {
      await destroyRoot(root)
    }
    expect(received.mock.calls).toHaveLength(1)
  })

  test("waits for a child that explicitly injects its parent service", async () => {
    const root = await createRoot()
    try {
      const timeline: Array<string> = []
      const gate = Promise.withResolvers<void>()
      let closed = false
      const provider = await root.use(
        class extends Service {
          constructor(ctx: CompatContext) {
            super(ctx, "foo")
          }
          *[Service.init]() {
            closed = false
            yield () => {
              closed = true
              timeline.push("provider closed")
            }
          }
          read() {
            timeline.push(`consumer read: ${closed ? "closed" : "open"}`)
          }
        }
      ) as CompatFiber
      await (provider as any).ctx.inject(
        ["foo"],
        ((ctx: CompatContext) => async () => {
          await gate.promise
          ;(ctx as any).foo.read()
        }) as any
      )
      const task = provider.dispose()
      await setImmediate()
      const closedDuringDrain = closed
      gate.resolve()
      await task
      expect(closedDuringDrain).toBe(false)
      expect(timeline).toEqual(["consumer read: open", "provider closed"])
    } finally {
      await destroyRoot(root)
    }
  })

  test("retains an ancestor injection until its child finishes cleanup", async () => {
    const root = await createRoot()
    try {
      const timeline: Array<string> = []
      const gate = Promise.withResolvers<void>()
      let closed = false
      await root.use(
        class extends Service {
          constructor(ctx: CompatContext) {
            super(ctx, "foo")
          }
          *[Service.init]() {
            closed = false
            yield () => {
              closed = true
              timeline.push("provider closed")
            }
          }
          read() {
            timeline.push(`consumer read: ${closed ? "closed" : "open"}`)
          }
        }
      )
      let childPromise!: PromiseLike<CompatFiber>
      await root.inject(
        ["foo"],
        ((ctx: CompatContext) => {
          childPromise = ctx.use(
            ((inner: CompatContext) => async () => {
              await gate.promise
              ;(inner as any).foo.read()
            }) as any
          ) as PromiseLike<CompatFiber>
        }) as any
      )
      await childPromise
      const task = root.fiber.dispose()
      await setImmediate()
      const closedDuringDrain = closed
      gate.resolve()
      await task
      expect(closedDuringDrain).toBe(false)
      expect(timeline).toEqual(["consumer read: open", "provider closed"])
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })

  test("retains transitive dependencies while a consumer providing another service drains", async () => {
    const root = await createRoot()
    const { Provider, gate, timeline, isClosed } = fixture()
    const fibers: Array<PromiseLike<CompatFiber>> = []
    try {
      const owner = await root.use(
        ((ctx: CompatContext) => {
          fibers.push(ctx.use(Provider) as PromiseLike<CompatFiber>)
          fibers.push(
            ctx.inject(
              ["foo"],
              ((inner: CompatContext) => {
                inner.provide("bar", {})
                return () => (inner as any).foo.read()
              }) as any
            ) as PromiseLike<CompatFiber>
          )
          fibers.push(
            ctx.inject(
              ["bar"],
              (() => async () => {
                timeline.push("consumer draining")
                await gate.promise
                timeline.push("consumer finished")
              }) as any
            ) as PromiseLike<CompatFiber>
          )
        }) as any
      ) as CompatFiber
      await Promise.all(fibers)
      const task = owner.dispose()
      await setImmediate()
      const closedDuringDrain = isClosed()
      gate.resolve()
      await task
      expect(closedDuringDrain).toBe(false)
      expect(timeline).toEqual([
        "consumer draining",
        "consumer finished",
        "consumer read: open",
        "provider closed"
      ])
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })

  test("releases dependencies after a cleanup error", async () => {
    const root = await createRoot()
    const { Provider, timeline } = fixture()
    const error = new Error("cleanup failed")
    const logged: Array<unknown> = []
    root.logger.error = (reason: unknown) => {
      logged.push(reason)
    }
    try {
      await root.use(Provider)
      await root.inject(
        ["foo"],
        ((ctx: CompatContext) => () => {
          ;(ctx as any).foo.read()
          throw error
        }) as any
      )
      await root.fiber.dispose()
      expect(timeline).toEqual(["consumer read: open", "provider closed"])
      expect(logged).toEqual([error])
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })

  test("allows unrelated providers and sibling effects to clean up concurrently", async () => {
    const root = await createRoot()
    const { Provider, gate, isClosed } = fixture()
    const independent = mock(() => undefined)
    const sibling = mock(() => undefined)
    try {
      await root.use(Provider)
      await root.use(
        ((ctx: CompatContext) => {
          ctx.provide("bar", {})
          return independent
        }) as any
      )
      await root.inject(
        ["foo"],
        ((ctx: CompatContext) => {
          ctx.effect(() => async () => {
            await gate.promise
            ;(ctx as any).foo.read()
          })
          ctx.effect(() => sibling)
        }) as any
      )
      const task = root.fiber.dispose()
      await setImmediate()
      const duringDrain = [isClosed(), independent.mock.calls.length, sibling.mock.calls.length]
      gate.resolve()
      await task
      expect(duringDrain).toEqual([false, 1, 1])
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })

  test("keeps an inherited service accessible to a child in a composed effect", async () => {
    const root = await createRoot()
    const read = mock(() => undefined)
    const held: { child?: CompatFiber } = {}
    try {
      const owner = await root.use(
        ((ctx: CompatContext) => {
          ctx.provide("foo", { read })
          ctx.effect(async function*() {
            const child = await ctx.use(
              ((inner: CompatContext) => () => (inner as any).foo.read()) as any
            ) as CompatFiber
            held.child = child
            yield () =>
              Effect.runPromise(
                Instance.dispose(child).pipe(Effect.provideService(Registry.Registry, root.serviceRegistry))
              )
          })
        }) as any
      ) as CompatFiber
      for (let i = 0; held.child === undefined && i < 100; i++) {
        await setImmediate()
      }
      expect(held.child).toBeDefined()
      await owner.dispose()
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })

  test("withdraws only the old binding without waiting for the next load", async () => {
    const root = await createRoot()
    try {
      const oldCleanup = Promise.withResolvers<void>()
      const versions: Array<number> = []
      const provider = await root.use((() => {}) as any) as CompatFiber
      const withdraw = (provider as any).ctx.provide("foo", { version: 1 })
      await root.inject(
        ["foo"],
        (async (ctx: CompatContext) => {
          versions.push((ctx as any).foo.version)
          return async () => {
            await oldCleanup.promise
            versions.push((ctx as any).foo.version)
          }
        }) as any
      )
      let withdrawn = false
      const task = Promise.resolve(withdraw()).then(() => {
        withdrawn = true
      })
      ;(provider as any).ctx.provide("foo", { version: 2 })
      oldCleanup.resolve()
      await setImmediate()
      const withdrawnBeforeSetup = withdrawn
      const currentVersion = (provider as any).ctx.foo?.version
      await task
      expect(withdrawnBeforeSetup).toBe(true)
      expect(currentVersion).toBe(2)
      expect(versions.slice(0, 2)).toEqual([1, 1])
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })

  test("withdraws only the old binding without waiting for the next load — consumer reload after replace (versions [1,1,2])", async () => {
    const root = await createRoot()
    try {
      const oldCleanup = Promise.withResolvers<void>()
      const newSetup = Promise.withResolvers<void>()
      const versions: Array<number> = []
      const provider = await root.use((() => {}) as any) as CompatFiber
      const withdraw = (provider as any).ctx.provide("foo", { version: 1 })
      const consumer = await root.inject(
        ["foo"],
        (async (ctx: CompatContext) => {
          versions.push((ctx as any).foo.version)
          if ((ctx as any).foo.version === 2) await newSetup.promise
          return async () => {
            await oldCleanup.promise
            versions.push((ctx as any).foo.version)
          }
        }) as any
      ) as CompatFiber
      let withdrawn = false
      const task = Promise.resolve(withdraw()).then(() => {
        withdrawn = true
      })
      ;(provider as any).ctx.provide("foo", { version: 2 })
      oldCleanup.resolve()
      await setImmediate()
      const withdrawnBeforeSetup = withdrawn
      const currentVersion = (provider as any).ctx.foo?.version
      newSetup.resolve()
      await task
      await consumer.await()
      expect(withdrawnBeforeSetup).toBe(true)
      expect(currentVersion).toBe(2)
      expect(versions).toEqual([1, 1, 2])
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })

  test("replaces a binding from the same provider during consumer initialization", async () => {
    const root = await createRoot()
    try {
      const setup = Promise.withResolvers<void>()
      const versions: Array<number> = []
      const withdraw = root.provide("foo", { version: 1 })
      const consumerPromise = root.inject(
        ["foo"],
        (async (ctx: CompatContext) => {
          versions.push((ctx as any).foo.version)
          await setup.promise
          return () => {
            versions.push(-(ctx as any).foo.version)
          }
        }) as any
      )
      await setImmediate()
      let withdrawn = false
      const task = Promise.resolve(withdraw()).then(() => {
        withdrawn = true
      })
      root.provide("foo", { version: 2 })
      setup.resolve()
      await consumerPromise
      await setImmediate()
      const withdrawnAfterSetup = withdrawn
      expect(withdrawnAfterSetup).toBe(true)
      expect((root as any).foo.version).toBe(2)
      expect(versions.slice(0, 2)).toEqual([1, -1])
      await task
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })

  test("replaces a binding from the same provider during consumer initialization — full reload timeline [1,-1,2,-2]", async () => {
    const root = await createRoot()
    try {
      const setup = Promise.withResolvers<void>()
      const versions: Array<number> = []
      const withdraw = root.provide("foo", { version: 1 })
      const consumer = root.inject(
        ["foo"],
        (async (ctx: CompatContext) => {
          versions.push((ctx as any).foo.version)
          await setup.promise
          return () => {
            versions.push(-(ctx as any).foo.version)
          }
        }) as any
      ) as PromiseLike<CompatFiber>
      await setImmediate()
      let withdrawn = false
      const task = Promise.resolve(withdraw()).then(() => {
        withdrawn = true
      })
      root.provide("foo", { version: 2 })
      setup.resolve()
      const fiber = await consumer
      await setImmediate()
      expect(withdrawn).toBe(true)
      expect((fiber.ctx as any).foo.version).toBe(2)
      await fiber.dispose()
      await task
      expect(versions).toEqual([1, -1, 2, -2])
    } finally {
      await destroyRoot(root).catch(() => undefined)
    }
  })
})
