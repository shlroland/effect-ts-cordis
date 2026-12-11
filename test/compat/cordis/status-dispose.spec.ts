import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Scope } from "effect"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import * as Instance from "../../../packages/core/src/engine/Instance.ts"
import { type CompatContext, withRoot } from "./harness.ts"

for (const state of ["UNLOADING", "DISPOSED"] as const) {
  test(`a throwing ${state} listener still releases the plugin's service and resources`, async () => {
    await withRoot(async (root) => {
      let cleanups = 0
      const mounted = await root.plugin((ctx: CompatContext) => {
        ctx.provide("observer-example", "published")
        return () => {
          cleanups++
        }
      })
      expect(root.get("observer-example")).toBe("published")

      const stop = root.on("internal/status", (current) => {
        if (current.id === mounted.id && current.state === FiberState[state]) throw new Error("status observer failed")
      })
      try {
        await expect(mounted.dispose()).rejects.toThrow("status observer failed")
      } finally {
        await stop()
      }

      expect(Effect.runSync(mounted.status)).toBe("Disposed")
      expect(root.get("observer-example")).toBeUndefined()
      expect(cleanups).toBe(1)
      await Effect.runPromise(Instance.dispose(mounted))
      expect(cleanups).toBe(1)
    })
  })
}

test("closing the instance scope settles queued reloads even when a status tap throws", async () => {
  const instance = await Effect.runPromise(Instance.make({ name: "observer-example" }))
  const request = instance.reload.enqueue(() => {})
  Instance.tapStatus(instance, (_from, to) => {
    if (to === "Disposed") throw new Error("status observer failed")
  })
  await expect(Effect.runPromise(Scope.close(instance.scope, Exit.void))).rejects.toThrow("status observer failed")
  expect(Effect.runSync(Deferred.isDone(request))).toBe(true)
  expect((await Effect.runPromiseExit(Deferred.await(request)))._tag).toBe("Failure")
})
