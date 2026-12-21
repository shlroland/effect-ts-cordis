/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/update.spec.ts
 * Compat C2b — concurrent updates coalesce onto the latest config.
 */
import { describe, expect, test } from "bun:test"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import { type CompatContext, createRoot, destroyRoot, withRoot } from "./harness.ts"

describe("Update", () => {
  test("skips superseded loads before executing the component", async () => {
    const root = await createRoot()
    const applied: Array<number> = []
    try {
      const fiber = root.plugin((_ctx: CompatContext, config: { value: number }) => {
        applied.push(config.value)
      }, { value: 1 })
      const first = fiber.update({ value: 2 })
      const second = fiber.update({ value: 3 })
      await Promise.all([first, second, fiber.await()])
      expect(applied).toEqual([3])
      expect(fiber.state).toBe(FiberState.ACTIVE)
    } finally {
      await destroyRoot(root)
    }
  })

  test("coalesces updates during unloading", async () => {
    const root = await createRoot()
    const unloading = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: Array<number> = []
    try {
      const fiber = root.plugin((_ctx: CompatContext, config: { value: number }) => {
        applied.push(config.value)
        return async () => {
          if (config.value !== 0) return
          unloading.resolve()
          await release.promise
        }
      }, { value: 0 })
      await fiber.await()
      const first = fiber.update({ value: 1 })
      await unloading.promise
      const second = fiber.update({ value: 2 })
      expect(applied).toEqual([0])
      expect(fiber.state).toBe(FiberState.UNLOADING)
      release.resolve()
      await Promise.all([first, second])
      expect(applied).toEqual([0, 2])
      expect(fiber.state).toBe(FiberState.ACTIVE)
    } finally {
      release.resolve()
      await destroyRoot(root)
    }
  })

  for (const inject of [false, true]) {
    test(`settles concurrent updates on the latest config (inject: ${inject})`, async () => {
      const root = await createRoot()
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const latestStarted = Promise.withResolvers<void>()
      const latestRelease = Promise.withResolvers<void>()
      const applied: Array<number> = []
      const disposed: Array<number> = []
      let settled = 0
      try {
        root.provide("foo", 1)
        const fiber = root.plugin(
          {
            inject: inject ? ["foo"] : [],
            async apply(ctx: CompatContext, config: { value: number }) {
              applied.push(config.value)
              if (inject) expect(ctx.get("foo")).toBe(1)
              if (config.value === 1) {
                started.resolve()
                await release.promise
              } else if (config.value === 3) {
                latestStarted.resolve()
                await latestRelease.promise
              }
              return () => {
                disposed.push(config.value)
              }
            }
          },
          { value: 0 }
        )
        await fiber.await()
        const first = Promise.resolve(fiber.update({ value: 1 })).then(() => {
          settled += 1
        })
        await started.promise
        const second = Promise.resolve(fiber.update({ value: 2 })).then(() => {
          settled += 1
        })
        const third = Promise.resolve(fiber.update({ value: 3 })).then(() => {
          settled += 1
        })
        release.resolve()
        await latestStarted.promise
        expect(applied).toEqual([0, 1, 3])
        expect(disposed).toEqual([0, 1])
        expect(settled).toBe(0)
        expect(fiber.state).toBe(FiberState.LOADING)
        latestRelease.resolve()
        await Promise.all([first, second, third])
        expect(settled).toBe(3)
        expect(fiber.config).toEqual({ value: 3 })
        expect(fiber.state).toBe(FiberState.ACTIVE)
      } finally {
        release.resolve()
        latestRelease.resolve()
        await destroyRoot(root)
      }
    })
  }

  test("cleans up a superseded failure without failing the latest update", async () => {
    const root = await createRoot()
    const logged: Array<unknown> = []
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: Array<number> = []
    const disposed: Array<number> = []
    try {
      root.logger.error = (...args: Array<unknown>) => {
        logged.push(args)
      }
      const fiber = root.plugin(async (ctx: CompatContext, config: { value: number }) => {
        applied.push(config.value)
        ctx.effect(() => () => {
          disposed.push(config.value)
        })
        if (config.value !== 1) return
        started.resolve()
        await release.promise
        throw new Error("superseded load")
      }, { value: 1 })
      await started.promise
      const updating = fiber.update({ value: 2 })
      release.resolve()
      await Promise.all([updating, fiber.await()])
      expect(applied).toEqual([1, 2])
      expect(disposed).toEqual([1])
      expect(logged).toHaveLength(1)
      expect(fiber.state).toBe(FiberState.ACTIVE)
    } finally {
      release.resolve()
      await destroyRoot(root)
    }
  })

  test("rejects all waiting updates when the latest load fails", async () => {
    const root = await createRoot()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: Array<number> = []
    const disposed: Array<number> = []
    try {
      root.logger.error = () => undefined
      const fiber = root.plugin(async (ctx: CompatContext, config: { value: number }) => {
        applied.push(config.value)
        ctx.effect(() => () => {
          disposed.push(config.value)
        })
        if (config.value === 1) {
          started.resolve()
          await release.promise
        } else if (config.value === 2) {
          throw new Error("latest load failed")
        }
      }, { value: 0 })
      await fiber.await()
      const first = fiber.update({ value: 1 })
      await started.promise
      const second = fiber.update({ value: 2 })
      const results = Promise.allSettled([first, second])
      release.resolve()
      for (const result of await results) {
        expect(result.status).toBe("rejected")
        if (result.status === "rejected") {
          expect((result.reason as Error).message).toBe("latest load failed")
        }
      }
      expect(applied).toEqual([0, 1, 2])
      expect(disposed).toEqual([0, 1, 2])
      expect(fiber.state).toBe(FiberState.FAILED)
    } finally {
      release.resolve()
      await destroyRoot(root)
    }
  })

  test("stops advancing an outdated async generator and collects its final yield", async () => {
    const root = await createRoot()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const events: Array<string> = []
    try {
      const fiber = root.plugin(async function*(_ctx: CompatContext, config: { value: number }) {
        events.push(`load ${config.value}`)
        if (config.value !== 1) return
        started.resolve()
        await release.promise
        yield () => {
          events.push("dispose 1")
        }
        events.push("outdated continuation")
      }, { value: 1 })
      await started.promise
      const updating = fiber.update({ value: 2 })
      release.resolve()
      await updating
      expect(events).toEqual(["load 1", "dispose 1", "load 2"])
      expect(fiber.state).toBe(FiberState.ACTIVE)
    } finally {
      release.resolve()
      await destroyRoot(root)
    }
  })

  test("waits for dependencies and loads only the latest config", async () => {
    const root = await createRoot()
    const applied: Array<number> = []
    try {
      const fiber = root.plugin(
        {
          inject: ["foo"],
          apply(ctx: CompatContext, config: { value: number }) {
            expect(ctx.get("foo")).toBe("available")
            applied.push(config.value)
          }
        },
        { value: 0 }
      )
      await Promise.all([fiber.update({ value: 1 }), fiber.update({ value: 2 })])
      expect(fiber.state).toBe(FiberState.PENDING)
      expect(applied).toEqual([])
      root.provide("foo", "available")
      await fiber.await()
      expect(applied).toEqual([2])
      expect(fiber.state).toBe(FiberState.ACTIVE)
    } finally {
      await destroyRoot(root)
    }
  })

  test("stores the raw and resolved config after an async listener accepts an update", () =>
    withRoot(async (root) => {
      const applied: Array<unknown> = []
      const received: Array<unknown> = []
      const mount = await root.plugin({
        Config: (raw: string) => ({ label: raw.toUpperCase() }),
        apply(ctx: CompatContext, config: unknown) {
          applied.push(config)
          ctx.on("internal/update", async (resolved: unknown) => {
            await Promise.resolve()
            received.push(resolved)
            return "accepted"
          })
        }
      }, "old")

      expect(await mount.update("new")).toBe("accepted")
      expect(applied).toEqual([{ label: "OLD" }])
      expect(received).toEqual([{ label: "NEW" }])
      expect(mount.config).toBe("new")
      expect(mount.rawConfig).toBe("new")
      expect(mount.effectiveConfig).toBe(received[0])
      await mount.restart()
      expect(applied).toEqual([{ label: "OLD" }, { label: "NEW" }])
    }))

  for (const firstFinishesLast of [false, true]) {
    test(`publishes only the latest accepted config (first finishes last: ${firstFinishesLast})`, () =>
      withRoot(async (root) => {
        const first = Promise.withResolvers<void>()
        const second = Promise.withResolvers<void>()
        const mount = await root.plugin((ctx) => {
          ctx.on("internal/update", (value: string) => value === "first" ? first.promise : second.promise)
        }, "initial")

        const older = mount.update("first")
        const newer = mount.update("second")
        if (firstFinishesLast) {
          second.resolve()
          await newer
        }
        first.resolve()
        await older
        const current = firstFinishesLast ? "second" : "initial"
        expect(mount.config).toBe(current)
        expect(mount.effectiveConfig).toBe(current)
        second.resolve()
        await newer
        expect(mount.config).toBe("second")
        expect(mount.effectiveConfig).toBe("second")
      }))
  }

  for (const accepted of [true, false]) {
    test(`keeps the latest successful config over a queued reload (accepted: ${accepted})`, () =>
      withRoot(async (root) => {
        const loading = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const applied: Array<string> = []
        const mount = root.plugin(async (ctx, value: string) => {
          applied.push(value)
          if (value !== "initial") return
          ctx.on("internal/update", async (config: string, next: () => unknown) => {
            if (config === "queued") return next()
            if (!accepted) throw new Error("rejected")
          })
          loading.resolve()
          await release.promise
        }, "initial")
        await loading.promise
        const queued = mount.update("queued")
        try {
          const latest = Promise.resolve(mount.update("latest"))
          if (accepted) await latest
          else await expect(latest).rejects.toThrow("rejected")
        } finally {
          release.resolve()
        }
        await queued
        const expected = accepted ? "latest" : "queued"
        expect(mount.config).toBe(expected)
        expect(mount.effectiveConfig).toBe(expected)
        expect(applied).toEqual(["initial", expected])
      }))
  }

  test("ignores a delayed next after a newer update has been accepted", () =>
    withRoot(async (root) => {
      const release = Promise.withResolvers<void>()
      const applied: Array<string> = []
      const mount = await root.plugin((ctx, config: string) => {
        applied.push(config)
        ctx.on("internal/update", async (value: string, next: () => unknown) => {
          if (value !== "delayed") return
          await release.promise
          return next()
        })
      }, "initial")
      const older = mount.update("delayed")
      await mount.update("accepted")
      release.resolve()
      await older
      expect(mount.config).toBe("accepted")
      expect(mount.effectiveConfig).toBe("accepted")
      expect(applied).toEqual(["initial"])
    }))

  test("a delayed next shares a newer running reload's failure", () =>
    withRoot(async (root) => {
      const loading = Promise.withResolvers<void>()
      const fail = Promise.withResolvers<void>()
      const proceed = Promise.withResolvers<void>()
      const forwarded = Promise.withResolvers<void>()
      const mount = await root.plugin(async (ctx, value: string) => {
        if (value === "latest") {
          loading.resolve()
          await fail.promise
          throw new Error("reload failed")
        }
        ctx.on("internal/update", async (config: string, next: () => unknown) => {
          if (config === "older") await proceed.promise
          const result = next()
          if (config === "older") forwarded.resolve()
          return result
        })
      }, "initial")
      const older = mount.update("older")
      const latest = mount.update("latest")
      const results = Promise.allSettled([older, latest])
      await loading.promise
      proceed.resolve()
      await forwarded.promise
      fail.resolve()
      expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"])
      expect(mount.config).toBe("latest")
      expect(mount.effectiveConfig).toBeUndefined()
    }))

  for (const restart of [false, true]) {
    test(`a delayed next shares a settled reload failure (restart: ${restart})`, () =>
      withRoot(async (root) => {
        const proceed = Promise.withResolvers<void>()
        let fail = true
        const mount = await root.plugin((ctx, value: string) => {
          if (value === "latest" && fail) throw new Error("reload failed")
          ctx.on("internal/update", async (config: string, next: () => unknown) => {
            if (config === "older") await proceed.promise
            return next()
          })
        }, "initial")
        const older = Promise.resolve(mount.update("older"))
        await expect(Promise.resolve(mount.update("latest"))).rejects.toThrow("reload failed")
        fail = false
        if (restart) await mount.restart()
        proceed.resolve()
        await expect(older).rejects.toThrow("reload failed")
        expect(mount.config).toBe("latest")
        await mount.update("recovered")
        expect(mount.effectiveConfig).toBe("recovered")
      }))
  }

  test("does not publish rejected updates or restore effective config after disposal", () =>
    withRoot(async (root) => {
      const release = Promise.withResolvers<void>()
      const mount = await root.plugin((ctx) => {
        ctx.on("internal/update", async (value: string) => {
          if (value === "invalid") throw new Error("rejected")
          await release.promise
        })
      }, "initial")
      await expect(Promise.resolve(mount.update("invalid"))).rejects.toThrow("rejected")
      expect(mount.config).toBe("initial")
      expect(mount.effectiveConfig).toBe("initial")
      const pending = mount.update("late")
      await mount.dispose()
      release.resolve()
      await pending
      expect(mount.config).toBe("initial")
      expect(mount.effectiveConfig).toBeUndefined()
    }))

  test("does not restart when a listener accepts an update during loading", async () => {
    const root = await createRoot()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const applied: Array<number> = []
    const received: Array<number> = []
    try {
      const fiber = root.plugin(async (ctx: CompatContext, config: { value: number }) => {
        applied.push(config.value)
        ctx.on("internal/update", (next: { value: number }) => {
          received.push(next.value)
        })
        started.resolve()
        await release.promise
      }, { value: 1 })
      await started.promise
      await fiber.update({ value: 2 })
      release.resolve()
      await fiber.await()
      expect(applied).toEqual([1])
      expect(received).toEqual([2])
      expect(fiber.config).toEqual({ value: 2 })
      expect(fiber.state).toBe(FiberState.ACTIVE)
    } finally {
      release.resolve()
      await destroyRoot(root)
    }
  })

  test("retains an update across service withdrawal and reactivation", async () => {
    const root = await createRoot()
    const unloading = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const reactivated = Promise.withResolvers<void>()
    const calls: Array<string> = []
    try {
      const withdraw = root.provide("dep", "first")
      const mount = root.plugin({
        inject: ["dep"],
        apply(ctx: CompatContext, config: string) {
          calls.push(`${ctx.get("dep")}:${config}`)
          if (config === "initial") {
            return async () => {
              unloading.resolve()
              await release.promise
            }
          }
          reactivated.resolve()
        }
      }, "initial")
      await mount.await()

      const withdrew = withdraw()
      await unloading.promise
      const updated = mount.update("updated")
      release.resolve()
      await Promise.all([withdrew, updated])
      await mount.await()
      expect(mount.state).toBe(FiberState.PENDING)
      expect(calls).toEqual(["first:initial"])

      root.provide("dep", "second")
      await reactivated.promise
      await mount.await()
      expect(mount.state).toBe(FiberState.ACTIVE)
      expect(calls).toEqual(["first:initial", "second:updated"])
    } finally {
      release.resolve()
      await destroyRoot(root)
    }
  })

  for (const superseded of [false, true]) {
    test(`settles a running update when its dependency is withdrawn (superseded: ${superseded})`, async () => {
      const root = await createRoot()
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const reactivated = Promise.withResolvers<void>()
      const loads: Array<string> = []
      try {
        const withdraw = root.provide("dep", "old")
        const mount = root.plugin({
          inject: ["dep"],
          async apply(ctx: CompatContext, config: string) {
            const value = ctx.get("dep")
            loads.push(`${value}:${config}`)
            if (value === "new") reactivated.resolve()
            if (value === "old" && config === "running") {
              started.resolve()
              await release.promise
            }
          }
        }, "initial")
        await mount.await()
        const running = mount.update("running")
        await started.promise
        const withdrawn = withdraw()
        const latest = superseded ? mount.update("latest") : undefined
        release.resolve()
        await Promise.all([withdrawn, running, latest])
        expect(mount.state).toBe(FiberState.PENDING)

        root.provide("dep", "new")
        await reactivated.promise
        await mount.await()
        expect(loads).toEqual(["old:initial", "old:running", superseded ? "new:latest" : "new:running"])
      } finally {
        release.resolve()
        await destroyRoot(root)
      }
    })
  }

  test("a retry clears the previous failure while waiting for a missing dependency", async () => {
    const root = await createRoot()
    try {
      const withdraw = root.provide("dep", true)
      const loaded = Promise.withResolvers<void>()
      const mount = root.plugin({
        inject: ["dep"],
        apply(_ctx: CompatContext, config: string) {
          if (config === "initial") throw new Error("initial failure")
          expect(config).toBe("retry")
          loaded.resolve()
        }
      }, "initial")
      await expect(mount.await()).rejects.toThrow("initial failure")
      await withdraw()

      await mount.update("retry")
      await mount.await()
      expect(mount.state).toBe(FiberState.PENDING)

      root.provide("dep", true)
      await loaded.promise
      await mount.await()
      expect(mount.state).toBe(FiberState.ACTIVE)
    } finally {
      await destroyRoot(root)
    }
  })

  test("does not load a queued config after disposal", async () => {
    const root = await createRoot()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const seen: Array<string> = []
    try {
      const mount = root.plugin(async (_ctx, config: string) => {
        seen.push(config)
        if (config === "running") {
          started.resolve()
          await release.promise
        }
      }, "initial")
      await mount.await()
      const running = mount.update("running")
      await started.promise
      const queued = mount.update("queued")
      const results = Promise.allSettled([running, queued])
      const inertia = mount.inertia
      expect(inertia).toBeDefined()
      await mount.dispose()
      release.resolve()
      await inertia
      expect(mount.inertia).toBeUndefined()
      expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"])
      expect(seen).toEqual(["initial", "running"])
      expect(() => mount.assertActive()).toThrow("INACTIVE_EFFECT")
    } finally {
      release.resolve()
      await destroyRoot(root)
    }
  })

  test("dispatches the update hook only to the instance being updated", async () => {
    const root = await createRoot()
    try {
      const received: Array<unknown> = []
      const first = root.plugin((ctx) => {
        ctx.on("internal/update", function(this: typeof ctx.fiber, config: string) {
          received.push(this, config)
        })
      })
      const seen: Array<string> = []
      const second = root.plugin((_ctx, config: string) => {
        seen.push(config)
      }, "initial")
      const instance = await first.await()
      await second.await()
      await second.update("reload")
      expect(seen).toEqual(["initial", "reload"])
      expect(received).toEqual([])
      await first.update("handled")
      expect(received[0]).toBe(instance)
      expect(received[1]).toBe("handled")
      expect(first.config).toBe("handled")
    } finally {
      await destroyRoot(root)
    }
  })
})
