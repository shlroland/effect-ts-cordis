/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/shadow.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, test } from "bun:test"

describe("Shadow", () => {
  test.skip("keeps caller metadata separate from the service shadow — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)

  test.skip("applies the service inject when entered from root — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)

  test.skip("resolves dependencies through a captured shadow — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)

  test.skip("resolves same-name own provisions at their definition sites — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)

  test.skip("keeps unchecked access for services provided on the root ctx — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)

  test.skip("exposes the caller without preserving shadow for noShadow services — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)

  test.skip("exposes the caller to callable services — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)

  test.skip("strips service shadow before creating components — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)

  test.skip("keeps the def site when a service derives from its own ctx — needs full service shadow / noShadow / def-site caller metadata", () =>
    undefined)
})
