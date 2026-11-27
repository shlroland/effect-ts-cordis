/**
 * Compat C2a.1 — `ctx.inject` wait + Service.init Active gate.
 */
import { describe, expect, mock, test } from "bun:test"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"
import { event, sleep } from "./utils.ts"

describe("Inject", () => {
  test("ctx.inject waits until the service is provided", async () => {
    const root = await createRoot()
    try {
      const callback = mock((_ctx: CompatContext) => undefined)
      const fiber = await root.inject(["foo"], callback as any)
      expect(callback.mock.calls).toHaveLength(0)

      root.provide("foo", { ok: true })
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(1)
      expect((callback.mock.calls[0]![0] as CompatContext as any).foo.ok).toBe(true)

      await (fiber as CompatFiber).dispose()
    } finally {
      await destroyRoot(root)
    }
  })

  test("static inject on { apply } waits for realm-local provide", async () => {
    const root = await createRoot()
    try {
      const callback = mock(() => undefined)
      await root.use({
        inject: ["foo"],
        apply: () => {
          callback()
        }
      } as any)
      expect(callback.mock.calls).toHaveLength(0)
      root.provide("foo", {})
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("pending inject blocked until Service.init completes", async () => {
    class Foo extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }

      async [Service.init]() {
        await new Promise<void>((resolve) => {
          this.ctx.on(event, () => resolve())
        })
      }
    }

    const root = await createRoot()
    try {
      const callback = mock(() => undefined)
      await root.inject(["foo"], callback as any)
      expect(callback.mock.calls).toHaveLength(0)

      // Do not await use — init blocks Active until `event` (Cordis pending inject).
      void root.use(Foo as any)
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(0)

      root.emit(event)
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })
})
