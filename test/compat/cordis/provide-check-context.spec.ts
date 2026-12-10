import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import { withRoot } from "./harness.ts"

test("strict provide checks resolve the configuration of each consuming context", async () => {
  await withRoot(async (root) => {
    const resolve = Reflect.get(Service.prototype, Service.resolveIntercept)
    const checked = new Set<boolean | undefined>()
    await root.use((ctx) => {
      const db = { ctx, name: "db", [Service.tracker]: { property: "ctx", associate: "db" } }
      ctx.reflect.provide("db", db, function(this: typeof db) {
        const wait = resolve.call(this).await
        checked.add(wait)
        return wait !== true
      })
    })
    const loaded: Array<string> = []
    const blocked = root.inject({ db: { await: true } }, () => {
      loaded.push("blocked")
    })
    const admitted = root.inject({ db: { await: false } }, () => {
      loaded.push("admitted")
    })
    const ordinary = root.inject(["db"], () => {
      loaded.push("ordinary")
    })
    await Promise.all([blocked.await(), admitted.await(), ordinary.await()])

    expect(Effect.runSync(blocked.status)).toBe("Pending")
    expect(Effect.runSync(admitted.status)).toBe("Active")
    expect(Effect.runSync(ordinary.status)).toBe("Active")
    expect(loaded.sort()).toEqual(["admitted", "ordinary"])
    expect(checked).toEqual(new Set([true, false, undefined]))
    expect(blocked.ctx.get("db")).toBeUndefined()
    expect(admitted.ctx.get("db")).toBeDefined()
  })
})
