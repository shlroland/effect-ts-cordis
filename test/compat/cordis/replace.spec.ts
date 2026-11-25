/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/replace.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, test } from "bun:test"

describe("Replace", () => {
  test.skip("swaps the implementation behind a fiber in place — needs registry.replace / fiber.replace API", () =>
    undefined)

  test.skip("emits internal/replace for each moved fiber — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("validates the config with the new schema — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("takes the dependencies of the new component — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("starts a pending fiber when the new component drops the missing dependency — needs registry.replace / fiber.replace API", () =>
    undefined)

  test.skip("starts a pending fiber when the new component injects an available service — needs registry.replace / fiber.replace API", () =>
    undefined)

  test.skip("stops depending on a dependency that the new component drops — needs registry.replace / fiber.replace API", () =>
    undefined)

  test.skip("reloads a consumer of a replaced service — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("merges the fibers into a registered component — needs registry.replace / fiber.replace API", () =>
    undefined)

  test.skip("restarts a failed fiber — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("leaves a fiber failed when the new component fails to apply — needs registry.replace / fiber.replace API", () =>
    undefined)

  test.skip("forwards the old component to the new one — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("forwards a component that is not registered — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("follows a chain of replacements — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("switches back to a replaced component — needs registry.replace / fiber.replace API", () => undefined)

  test.skip("unregisters the new component when its last fiber is disposed — needs registry.replace / fiber.replace API", () =>
    undefined)
})
