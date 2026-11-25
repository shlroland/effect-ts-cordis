/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/update.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, test } from "bun:test"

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

  test.skip("does not load a queued config after disposal — needs fiber.update / config coalescing API", () =>
    undefined)
})
