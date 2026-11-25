/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/utils.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, test } from "bun:test"

describe("DisposableList", () => {
  test.skip("iterates unshifted entries before pushed ones — DisposableList not exported / not implemented", () =>
    undefined)

  test.skip("disposer removes its own entry after a later push — DisposableList not exported / not implemented", () =>
    undefined)

  test.skip("disposer removes its own entry after a later unshift — DisposableList not exported / not implemented", () =>
    undefined)

  test.skip("delete removes the entry it was given — DisposableList not exported / not implemented", () => undefined)

  test.skip("delete removes an unshifted entry — DisposableList not exported / not implemented", () => undefined)

  test.skip("clear removes every entry and returns them in order — DisposableList not exported / not implemented", () =>
    undefined)
})
