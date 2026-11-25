/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/intercept.spec.ts
 * Compat C1 — intercept merge via EngineContext.resolveConfig (no Service.resolveIntercept yet).
 */
import { describe, expect, test } from "bun:test"
import * as EngineContext from "../../../src/engine/EngineContext.ts"
import { createRoot, destroyRoot } from "./harness.ts"

describe("Intercept", () => {
  test("merge context intercepts from outer to inner", async () => {
    const root = await createRoot()
    try {
      const ctx = root.intercept("foo", { a: 1, b: 1 }).intercept("foo", { b: 2 })
      expect(EngineContext.resolveConfig(ctx.engineContext, "foo")).toEqual({ a: 1, b: 2 })
      expect(EngineContext.resolveConfig(root.engineContext, "foo")).toEqual({})
    } finally {
      await destroyRoot(root)
    }
  })

  test.skip("merge injected config under context intercepts — needs fiber.inject config merge", () => undefined)

  test.skip("take injected config from the declaring fiber — needs fiber.inject config merge", () => undefined)

  test.skip("stop looking for injected config at an isolation boundary — needs fiber.inject config merge", () =>
    undefined)

  test.skip("take no injected config for own provisions — needs fiber.inject config merge", () => undefined)

  test.skip("take injected config from the def site — needs Service inject config", () => undefined)

  test.skip("custom merge — needs Service.mergeIntercept", () => undefined)
})
