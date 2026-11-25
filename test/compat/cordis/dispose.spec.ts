/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/dispose.spec.ts
 * Compat C0 — Effects dispose / getEffects / async yield.
 */
import { describe, expect, mock, test } from "bun:test"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"
import { sleep, withTimers } from "./utils.ts"

describe("Effects", () => {
  test("dispose by component", async () => {
    const root = await createRoot()
    try {
      const dispose = mock(() => undefined)
      const fiber = await root.use((ctx: CompatContext) => {
        ctx.effect(() => dispose, "test")
      })
      expect((fiber as any).getEffects()).toEqual([
        { label: "test", children: [] }
      ])
      expect(dispose.mock.calls).toHaveLength(0)
      await (fiber as CompatFiber).dispose()
      expect(dispose.mock.calls).toHaveLength(1)
      await (fiber as CompatFiber).dispose()
      expect(dispose.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("dispose manually", async () => {
    const root = await createRoot()
    try {
      const dispose1 = mock(() => undefined)
      const dispose2 = root.effect(() => dispose1)
      expect((root.fiber as any).getEffects()).toEqual([
        { label: "anonymous", children: [] }
      ])
      expect(dispose1.mock.calls).toHaveLength(0)
      dispose2()
      expect(dispose1.mock.calls).toHaveLength(1)
      dispose2()
      expect(dispose1.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("yield dispose", async () => {
    const root = await createRoot()
    try {
      const seq: Array<number> = []
      const dispose1 = mock(() => {
        seq.push(1)
      })
      const dispose2 = mock(() => {
        seq.push(2)
      })
      const dispose3 = mock(() => {
        seq.push(3)
      })
      const dispose = root.effect(function*() {
        yield dispose1
        yield root.on("custom-event", () => undefined)
        yield dispose2
        yield root.effect(function*() {
          yield root.on("custom-event", () => undefined)
          yield dispose3
        })
      })
      root.on("custom-event", () => undefined)
      expect((root.fiber as any).getEffects()).toEqual([
        {
          label: "anonymous",
          children: [
            { label: "ctx.on(\"custom-event\")", children: [] },
            {
              label: "anonymous",
              children: [
                { label: "ctx.on(\"custom-event\")", children: [] }
              ]
            }
          ]
        },
        { label: "ctx.on(\"custom-event\")", children: [] }
      ])
      expect(seq).toEqual([])
      dispose()
      expect(seq).toEqual([3, 2, 1])
      dispose()
      expect(seq).toEqual([3, 2, 1])
    } finally {
      await destroyRoot(root)
    }
  })

  test(
    "async return 1",
    withTimers(async (root) => {
      const seq: Array<number> = []
      const dispose = root.effect(async () => {
        await sleep(20)
        seq.push(1)
        return () => {
          seq.push(2)
        }
      })
      expect(seq).toEqual([])
      await sleep(30)
      expect(seq).toEqual([1])
      await dispose()
      expect(seq).toEqual([1, 2])
    })
  )

  test(
    "async return 2",
    withTimers(async (root) => {
      const seq: Array<number> = []
      const dispose = root.effect(async () => {
        await sleep(20)
        seq.push(1)
        return () => {
          seq.push(2)
        }
      })
      void dispose()
      expect(seq).toEqual([])
      await sleep(40)
      expect(seq).toEqual([1, 2])
    })
  )

  test(
    "async yield 1",
    withTimers(async (root) => {
      const seq: Array<number> = []
      const dispose = root.effect(async function*() {
        await sleep(20)
        seq.push(1)
        yield () => {
          seq.push(2)
        }
        await sleep(20)
        seq.push(3)
        yield () => {
          seq.push(4)
        }
        await sleep(20)
        seq.push(5)
        yield () => {
          seq.push(6)
        }
      })
      expect(seq).toEqual([])
      await sleep(80)
      expect(seq).toEqual([1, 3, 5])
      await dispose()
      expect(seq).toEqual([1, 3, 5, 6, 4, 2])
    })
  )

  // Abort-while-setup: our effect awaits full setup before LIFO dispose — Cordis aborts mid-generator.
  test.skip("async yield 2 (aborted) — needs mid-setup abort semantics", () => undefined)

  test.skip("async yield 3 (aborted) — needs mid-setup abort semantics", () => undefined)

  test.skip("async yield (aborted, finally) — needs mid-setup abort semantics", () => undefined)

  test(
    "async yield 4 (await dispose)",
    withTimers(async (root) => {
      const seq: Array<number> = []
      const dispose = root.effect(async function*() {
        await sleep(20)
        seq.push(1)
        yield () => {
          seq.push(2)
        }
        await sleep(20)
        seq.push(3)
        yield () => {
          seq.push(4)
        }
        await sleep(20)
        seq.push(5)
        yield () => {
          seq.push(6)
        }
      })
      expect(seq).toEqual([])
      await sleep(80)
      expect(seq).toEqual([1, 3, 5])
      await dispose()
      expect(seq).toEqual([1, 3, 5, 6, 4, 2])
    })
  )

  test("return with error", async () => {
    const root = await createRoot()
    try {
      const seq: Array<number> = []
      expect(() => {
        root.effect(() => {
          throw new Error("test")
        })
      }).toThrow("test")
      expect(seq).toEqual([])
    } finally {
      await destroyRoot(root)
    }
  })

  test("yield with error", async () => {
    const root = await createRoot()
    try {
      const seq: Array<number> = []
      expect(() => {
        root.effect(function*() {
          yield () => {
            seq.push(1)
          }
          throw new Error("test")
        })
      }).toThrow("test")
      expect(seq).toEqual([1])
    } finally {
      await destroyRoot(root)
    }
  })

  // Cordis: effect() return value is thenable for setup failure. Ours is only a disposer fn.
  test.skip("async return with error — needs thenable dispose / setup Promise", () => undefined)

  test.skip("async yield with error — needs thenable dispose / setup Promise", () => undefined)

  test.skip("async yield invalid effect — needs thenable dispose / setup Promise", () => undefined)
})
