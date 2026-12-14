import { expect, test } from "bun:test"
import { withRoot } from "../compat/cordis/harness.ts"

for (const key of ["inject", "Config", "name"]) {
  test(`a throwing ${key} getter leaves all mounts and component aliases intact`, () =>
    withRoot(async (root) => {
      let loads = 0
      const old = () => {
        loads++
      }
      const first = await root.plugin(old)
      const second = await root.plugin(old)
      const original = root.registry.get(old)
      const next = Object.defineProperty({ apply() {} }, key, {
        get() {
          throw new Error("cannot prepare")
        }
      })
      let replaced = 0
      root.on("internal/replace", () => {
        replaced++
      })
      expect(() => root.registry.replace(old, next)).toThrow("cannot prepare")
      expect([...root.registry.keys()]).toEqual([old])
      expect(root.registry.get(old)).toBe(original)
      expect(root.registry.has(next)).toBe(false)
      expect([...(original?.fibers ?? [])]).toEqual([first, second])
      expect(first.runtime).toBe(original)
      expect(second.runtime).toBe(original)
      expect(replaced).toBe(0)
      expect((await root.plugin(old)).runtime).toBe(original)
      expect(loads).toBe(3)
    }))
}

test("asynchronous replace observers are invoked for every mount", () =>
  withRoot(async (root) => {
    const previous = () => {}
    const first = await root.plugin(previous)
    const second = await root.plugin(previous)
    const notified: Array<unknown> = []
    const finished = Promise.withResolvers<void>()
    root.on("internal/replace", async (moved: unknown) => {
      await Promise.resolve()
      notified.push(moved)
      if (notified.length === 2) finished.resolve()
    })
    const moved = root.registry.replace(previous, () => {})
    await Promise.all([finished.promise, ...moved.map((fiber) => fiber.await())])
    expect(notified).toEqual([first, second])
  }))
