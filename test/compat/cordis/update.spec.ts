/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/update.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, expect, test } from "bun:test"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import { type CompatContext, createRoot, destroyRoot } from "./harness.ts"

describe("Update", () => {
  test.skip("skips superseded loads before executing the component — needs fiber.update / config coalescing API", () =>
    undefined)

  test.skip("coalesces updates during unloading — needs fiber.update / config coalescing API", () => undefined)

  test.skip("cleans up a superseded failure without failing the latest update — needs fiber.update / config coalescing API", () =>
    undefined)

  test.skip("rejects all waiting updates when the latest load fails — needs fiber.update / config coalescing API", () =>
    undefined)

  test.skip("stops advancing an outdated async generator and collects its final yield — needs fiber.update / config coalescing API", () =>
    undefined)

  test.skip("waits for dependencies and loads only the latest config — needs fiber.update / config coalescing API", () =>
    undefined)

  test.skip("does not restart when a listener accepts an update during loading — needs fiber.update / config coalescing API", () =>
    undefined)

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
