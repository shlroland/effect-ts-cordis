/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/service-dispose.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, test } from "bun:test"

describe("Service dispose", () => {
  test.skip("waits for a disposing consumer that has already left the registry — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("withdraws one binding without waiting for another binding from the same provider — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("retains transitive dependencies while a consumer providing another service drains — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("releases dependencies after a cleanup error — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("keeps provider listeners alive through the final consumer event — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("allows unrelated providers and sibling effects to clean up concurrently — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("keeps an inherited service accessible to a child in a composed effect — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("retains an ancestor injection until its child finishes cleanup — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("waits for a child that explicitly injects its parent service — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("withdraws only the old binding without waiting for the next load — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)

  test.skip("replaces a binding from the same provider during consumer initialization — needs L-Unload edge cases + concurrent cleanup parity", () =>
    undefined)
})
