/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/dispose.spec.ts
 * Covers manual and scope disposal, including async disposers.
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
      const firstListener = mock(() => undefined)
      const nestedListener = mock(() => undefined)
      const rootListener = mock(() => undefined)
      const dispose = root.effect(function*() {
        yield dispose1
        yield root.on("custom-event", firstListener)
        yield dispose2
        yield root.effect(function*() {
          yield root.on("custom-event", nestedListener)
          yield dispose3
        })
      })
      root.on("custom-event", rootListener)
      await root.parallel("custom-event")
      expect(firstListener).toHaveBeenCalledTimes(1)
      expect(nestedListener).toHaveBeenCalledTimes(1)
      expect(seq).toEqual([])
      dispose()
      expect(seq).toEqual([3, 2, 1])
      await root.parallel("custom-event")
      expect(firstListener).toHaveBeenCalledTimes(1)
      expect(nestedListener).toHaveBeenCalledTimes(1)
      expect(rootListener).toHaveBeenCalledTimes(2)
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
      await dispose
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
      const disposed = dispose()
      expect(seq).toEqual([])
      await disposed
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
      await dispose
      expect(seq).toEqual([1, 3, 5])
      await dispose()
      expect(seq).toEqual([1, 3, 5, 6, 4, 2])
    })
  )

  test(
    "async yield 2 (aborted)",
    withTimers(async (root) => {
      const seq: Array<number> = []
      const dispose = root.effect(async function*() {
        await sleep(40)
        seq.push(1)
        yield () => {
          seq.push(2)
        }
        await sleep(40)
        seq.push(3)
        yield () => {
          seq.push(4)
        }
        await sleep(40)
        seq.push(5)
        yield () => {
          seq.push(6)
        }
      })
      await sleep(10)
      const pending = dispose()
      expect(seq).toEqual([])
      await pending
      expect(seq).toEqual([1, 2])
    })
  )

  test(
    "async yield 3 (aborted)",
    withTimers(async (root) => {
      const seq: Array<number> = []
      const dispose = root.effect(async function*() {
        await sleep(40)
        seq.push(1)
        yield () => {
          seq.push(2)
        }
        await sleep(40)
        seq.push(3)
        yield () => {
          seq.push(4)
        }
        await sleep(40)
        seq.push(5)
        yield () => {
          seq.push(6)
        }
      })
      expect(seq).toEqual([])
      await sleep(40)
      expect(seq).toEqual([1])
      const pending = dispose()
      expect(seq).toEqual([1])
      await pending
      expect(seq).toEqual([1, 3, 4, 2])
    })
  )

  test(
    "async yield (aborted, finally)",
    withTimers(async (root) => {
      const seq: Array<number> = []
      const dispose = root.effect(async function*() {
        try {
          yield () => {
            seq.push(1)
          }
          await sleep(40)
          yield () => {
            seq.push(2)
          }
          await sleep(40)
          yield () => {
            seq.push(3)
          }
        } finally {
          seq.push(0)
        }
      })
      await sleep(10)
      const disposing = dispose()
      await disposing
      expect(seq).toEqual([0, 2, 1])
    })
  )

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
      const done = await dispose
      expect(seq).toEqual([1, 3, 5])
      await done()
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

  test("async return with error", async () => {
    const root = await createRoot()
    try {
      const seq: Array<number> = []
      const dispose = root.effect(async () => {
        throw new Error("test")
      })
      expect(seq).toEqual([])
      let caught: unknown
      try {
        await dispose
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toBe("test")
      expect(seq).toEqual([])
    } finally {
      await destroyRoot(root)
    }
  })

  test("async yield with error", async () => {
    const root = await createRoot()
    try {
      const seq: Array<number> = []
      const dispose = root.effect(async function*() {
        yield () => {
          seq.push(1)
        }
        throw new Error("test")
      })
      expect(seq).toEqual([])
      let caught: unknown
      try {
        await dispose
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toBe("test")
      expect(seq).toEqual([1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("async yield invalid effect", async () => {
    const root = await createRoot()
    try {
      const seq: Array<number> = []
      const dispose = root.effect(async function*() {
        try {
          yield () => {
            seq.push(1)
          }
          yield 1 as never
        } finally {
          seq.push(0)
        }
      })
      let caught: unknown
      try {
        await dispose
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TypeError)
      expect(seq).toEqual([0, 1])
    } finally {
      await destroyRoot(root)
    }
  })
})
