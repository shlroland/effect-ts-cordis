import { expect, test } from "bun:test"
import { Effect } from "effect"
import { withRoot } from "../compat/cordis/harness.ts"

test("a restarted component does not accept writes or mounts from its previous context", async () => {
  await withRoot(async (root) => {
    let generation = 0
    const mounted = await root.plugin((ctx) => {
      ctx.provide("db", ++generation)
    })
    const stale = mounted.ctx
    await mounted.restart()
    expect(() => stale.set("db", 3)).toThrow("inactive context")
    expect(() => stale.plugin(() => {})).toThrow("inactive context")
    expect(() => stale.registry.plugin(() => {})).toThrow("inactive context")
    expect(root.get("db")).toBe(2)
    mounted.ctx.set("db", 4)
    await mounted.ctx.plugin((ctx) => {
      ctx.provide("child", true)
    })
    expect(root.get("db")).toBe(4)
    expect(root.get("child")).toBe(true)
  })
})

test("a failing entry rolls back the child before returning to the caller", async () => {
  await withRoot(async (root) => {
    const component = () => {}
    expect(() =>
      root.plugin(component, undefined, "bad", {
        entry() {
          throw new Error("invalid entry")
        }
      })
    ).toThrow("invalid entry")
    expect(root.registry.size).toBe(0)
    expect(Effect.runSync(root.fiber.children)).toHaveLength(0)
    await root.plugin(component)
    expect(root.registry.size).toBe(1)
    expect(Effect.runSync(root.fiber.children)).toHaveLength(1)
  })
})

test("extending with the same instance retains its activation lifetime", async () => {
  await withRoot(async (root) => {
    const mounted = await root.plugin((ctx) => {
      ctx.provide("state", 1)
    })
    const before = mounted.ctx.extend({ fiber: mounted.ctx.fiber })
    before.set("state", 2)
    expect(root.get("state")).toBe(2)
    await mounted.restart()
    expect(() => before.set("state", 3)).toThrow("inactive context")
    expect(() => before.use(() => {})).toThrow("inactive context")
    expect(root.get("state")).toBe(1)
  })
})
