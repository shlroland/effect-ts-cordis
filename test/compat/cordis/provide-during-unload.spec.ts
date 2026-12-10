import { expect, test } from "bun:test"
import { Effect } from "effect"
import { type CompatContext, withRoot } from "./harness.ts"

test.each(["dispose", "dependency withdrawal"])("rejects new services during provider %s", async (reason) => {
  await withRoot(async (root) => {
    const withdraw = root.provide("prerequisite", {})
    let host!: CompatContext
    const provider = await root.inject(["prerequisite"], (ctx) => {
      host = ctx
      ctx.provide("existing", {})
    })
    const enteredCleanup = Promise.withResolvers<void>()
    const finishCleanup = Promise.withResolvers<void>()
    let cleaned = false
    const consumer = await root.inject(["existing"], () => async () => {
      enteredCleanup.resolve()
      await finishCleanup.promise
      cleaned = true
    })
    const draining = reason === "dispose" ? provider.dispose() : withdraw()
    try {
      await enteredCleanup.promise
      expect(() => host.provide("fresh", {})).toThrow("cannot create effect on inactive context")
      expect(root.hasProvided("fresh")).toBe(false)
      let started = false
      const late = await root.inject(["fresh"], () => {
        started = true
      })
      expect(Effect.runSync(late.status)).toBe("Pending")
      expect(started).toBe(false)
    } finally {
      finishCleanup.resolve()
      await draining
    }
    expect(cleaned).toBe(true)
    expect(Effect.runSync(consumer.status)).toBe("Pending")
    expect(Effect.runSync(provider.status)).toBe(reason === "dispose" ? "Disposed" : "Pending")
  })
})
