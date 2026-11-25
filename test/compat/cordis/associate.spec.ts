/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/associate.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, test } from "bun:test"

describe("Association", () => {
  test.skip("service injection — nested foo.bar not projected onto foo.bar", () => undefined)

  test.skip("property injection — needs associate / dotted provide inject", () => undefined)

  test.skip("associated type - service injection — needs Service.tracker.associate", () => undefined)

  test.skip("associated type - accessor injection — needs accessor + associate", () => undefined)

  test.skip("associated access follows the service fiber — needs associate + fiber shadow", () => undefined)

  test.skip("inspect — needs custom util.inspect", () => undefined)
})
