/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/decorator.spec.ts
 * Compat C2b — `@Inject` on a class method waits for the service, then disposes with it.
 */
import { describe, expect, mock, test } from "bun:test"
import { Inject } from "../../../packages/core/src/bridge/internal/fiberInject.ts"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"

describe("Decorator", () => {
  test("@Inject on class method", async () => {
    const callback = mock(() => undefined)
    const dispose = mock(() => undefined)

    class Foo extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }
    }

    class Bar extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "bar")
      }

      @Inject("foo")
      method() {
        callback()
        return dispose
      }
    }

    const root = await createRoot()
    try {
      await root.use(Bar)
      expect(callback.mock.calls).toHaveLength(0)
      expect(dispose.mock.calls).toHaveLength(0)
      const fiber = await root.use(Foo) as CompatFiber
      expect(callback.mock.calls).toHaveLength(1)
      expect(dispose.mock.calls).toHaveLength(0)
      await fiber.dispose()
      expect(callback.mock.calls).toHaveLength(1)
      expect(dispose.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })
})
