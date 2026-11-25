/**
 * Compat C2a — `ctx.inject` wait + admission (upstream service/isolate inject cases).
 */
import { describe, expect, mock, test } from "bun:test"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"
import { sleep } from "./utils.ts"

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
      })
      expect(callback.mock.calls).toHaveLength(0)
      root.provide("foo", {})
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test.skip("pending inject / Service.init — needs Active gate until init completes", () => undefined)
})
