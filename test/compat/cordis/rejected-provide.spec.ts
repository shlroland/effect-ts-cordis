import { expect, test } from "bun:test"
import { type CompatContext, withRoot } from "./harness.ts"

test("a rejected provide leaves its name available to a live accessor", () =>
  withRoot(async (root) => {
    let stale!: CompatContext
    const owner = await root.use((ctx) => {
      stale = ctx
    })
    await owner.dispose()

    expect(() => stale.provide("ghost", {})).toThrow("cannot create effect on inactive context")
    expect(root.reflect.props["ghost"]).toBeUndefined()
    expect(root.hasProvided("ghost")).toBe(false)
    root.accessor("ghost", { get: () => 42 })
    expect(root.reflect.props["ghost"]?.type).toBe("accessor")
    expect(() => root.provide("ghost", {})).toThrow("property \"ghost\" is already declared as accessor")

    root.provide("live", {})
    expect(() => root.accessor("live", { get: () => 42 })).toThrow("property \"live\" is already declared as service")
  }))
