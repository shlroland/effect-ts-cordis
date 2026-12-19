/**
 * MountSettings.intercept / resolveConfig — S4 config fragments (plain objects only).
 *
 * Intended API: intercept(settings, name, fragment) appends one InterceptFragment;
 * resolveConfig shallow-merges fragments left-to-right for that name.
 */
import { describe, expect, test } from "bun:test"
import * as MountSettings from "../../packages/core/src/engine/MountSettings.ts"

describe("MountSettings.intercept", () => {
  test("resolveConfig is empty object when nothing was intercepted", () => {
    const settings = MountSettings.make()
    expect(MountSettings.resolveConfig(settings, "database")).toEqual({})
  })

  test("intercept does not mutate the parent", () => {
    const root = MountSettings.make()
    const child = MountSettings.intercept(root, "database", { timeout: 5 })
    expect(MountSettings.resolveConfig(root, "database")).toEqual({})
    expect(MountSettings.resolveConfig(child, "database")).toEqual({ timeout: 5 })
  })

  test("chained intercept merges fragments; later keys win", () => {
    const root = MountSettings.make()
    const mid = MountSettings.intercept(root, "database", { timeout: 5, retries: 1 })
    const leaf = MountSettings.intercept(mid, "database", { retries: 2 })
    expect(MountSettings.resolveConfig(leaf, "database")).toEqual({
      timeout: 5,
      retries: 2
    })
    // Ancestors unchanged
    expect(MountSettings.resolveConfig(mid, "database")).toEqual({
      timeout: 5,
      retries: 1
    })
  })

  test("different service names do not share fragments", () => {
    const root = MountSettings.make()
    const withDb = MountSettings.intercept(root, "database", { timeout: 5 })
    const withBoth = MountSettings.intercept(withDb, "logger", { level: "info" })
    expect(MountSettings.resolveConfig(withBoth, "database")).toEqual({ timeout: 5 })
    expect(MountSettings.resolveConfig(withBoth, "logger")).toEqual({ level: "info" })
  })

  test("isolate preserves interceptMap; intercept preserves isolateMap", () => {
    const root = MountSettings.make()
    const isolated = MountSettings.isolate(root, "database", "lab")
    const intercepted = MountSettings.intercept(isolated, "database", { timeout: 5 })

    expect(MountSettings.realmFor(intercepted, "database")).toBe("lab")
    expect(MountSettings.resolveConfig(intercepted, "database")).toEqual({ timeout: 5 })

    // isolate from an intercepted parent keeps fragments
    const isolatedAgain = MountSettings.isolate(intercepted, "logger")
    expect(MountSettings.resolveConfig(isolatedAgain, "database")).toEqual({ timeout: 5 })
    expect(MountSettings.realmFor(isolatedAgain, "database")).toBe("lab")
  })
})

test("configuration merge preserves special own keys as data", () => {
  const outer = MountSettings.intercept(MountSettings.make(), "db", { ["__proto__"]: { enabled: false } })
  const inner = MountSettings.intercept(outer, "db", { ["__proto__"]: { enabled: true } })
  const result = MountSettings.resolveConfig(inner, "db")
  expect(Object.hasOwn(result, "__proto__")).toBe(true)
  expect(result["__proto__"]).toEqual({ enabled: true })
  expect(result.enabled).toBeUndefined()
})
