/**
 * EngineContext.intercept / resolveConfig — S4 config fragments (plain objects only).
 *
 * Intended API: intercept(ctx, name, fragment) appends one InterceptFragment;
 * resolveConfig shallow-merges fragments left-to-right for that name.
 */
import { describe, expect, test } from "bun:test"
import * as EngineContext from "../../packages/core/src/engine/EngineContext.ts"

describe("EngineContext.intercept", () => {
  test("resolveConfig is empty object when nothing was intercepted", () => {
    const ctx = EngineContext.make()
    expect(EngineContext.resolveConfig(ctx, "database")).toEqual({})
  })

  test("intercept does not mutate the parent", () => {
    const root = EngineContext.make()
    const child = EngineContext.intercept(root, "database", { timeout: 5 })
    expect(EngineContext.resolveConfig(root, "database")).toEqual({})
    expect(EngineContext.resolveConfig(child, "database")).toEqual({ timeout: 5 })
  })

  test("chained intercept merges fragments; later keys win", () => {
    const root = EngineContext.make()
    const mid = EngineContext.intercept(root, "database", { timeout: 5, retries: 1 })
    const leaf = EngineContext.intercept(mid, "database", { retries: 2 })
    expect(EngineContext.resolveConfig(leaf, "database")).toEqual({
      timeout: 5,
      retries: 2
    })
    // Ancestors unchanged
    expect(EngineContext.resolveConfig(mid, "database")).toEqual({
      timeout: 5,
      retries: 1
    })
  })

  test("different service names do not share fragments", () => {
    const root = EngineContext.make()
    const withDb = EngineContext.intercept(root, "database", { timeout: 5 })
    const withBoth = EngineContext.intercept(withDb, "logger", { level: "info" })
    expect(EngineContext.resolveConfig(withBoth, "database")).toEqual({ timeout: 5 })
    expect(EngineContext.resolveConfig(withBoth, "logger")).toEqual({ level: "info" })
  })

  test("isolate preserves interceptMap; intercept preserves isolateMap", () => {
    const root = EngineContext.make()
    const isolated = EngineContext.isolate(root, "database", "lab")
    const intercepted = EngineContext.intercept(isolated, "database", { timeout: 5 })

    expect(EngineContext.realmFor(intercepted, "database")).toBe("lab")
    expect(EngineContext.resolveConfig(intercepted, "database")).toEqual({ timeout: 5 })

    // isolate from an intercepted parent keeps fragments
    const isolatedAgain = EngineContext.isolate(intercepted, "logger")
    expect(EngineContext.resolveConfig(isolatedAgain, "database")).toEqual({ timeout: 5 })
    expect(EngineContext.realmFor(isolatedAgain, "database")).toBe("lab")
  })
})
