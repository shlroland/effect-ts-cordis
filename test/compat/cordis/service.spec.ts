/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/service.spec.ts
 * Compat C1 — mostly inject/init/set; skip until accessor surface lands.
 */
import { describe, expect, test } from "bun:test"
import { Service } from "../../../src/bridge/Service.ts"
import { type CompatContext, createRoot, destroyRoot } from "./harness.ts"

describe("Service", () => {
  test("basic Service provide on construct", async () => {
    class Foo extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }
    }

    const root = await createRoot()
    try {
      await root.use(Foo)
      expect((root as any).foo).toBeInstanceOf(Foo)
    } finally {
      await destroyRoot(root)
    }
  })

  test.skip("pending inject / Service.init — needs inject + init gate", () => undefined)

  test.skip("traceable effect (with inject) — needs inject", () => undefined)

  test.skip("traceable effect (without inject) — needs inject + set", () => undefined)

  test.skip("provide / set / accessor variants — needs full accessor", () => undefined)
})
