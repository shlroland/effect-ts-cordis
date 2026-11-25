/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/reflect.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, test } from "bun:test"

describe("Reflect", () => {
  test.skip("Context.is() — Context.is not on facade", () => undefined)

  test.skip("access check — prototype / set-without-provide / duplicate provide messaging diverge", () => undefined)

  test.skip("service injection — needs warn + set + mixin get semantics", () => undefined)

  test.skip("access error — needs inactive-context stack + set gate", () => undefined)

  test.skip("service inject leak — needs inactive-context gate after dispose", () => undefined)

  test.skip(
    "does not load a fiber disposed during service notification — needs internal/status + mid-notify dispose",
    () => undefined
  )
})
