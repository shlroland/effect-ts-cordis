/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/utils.spec.ts
 */
import { describe, expect, test } from "bun:test"
import { DisposableList } from "../../../src/bridge/DisposableList.ts"

describe("DisposableList", () => {
  const a = { name: "a" }
  const b = { name: "b" }
  const c = { name: "c" }
  const d = { name: "d" }

  test("iterates unshifted entries before pushed ones", () => {
    const list = new DisposableList<object>()
    list.push(a)
    list.unshift(b)
    list.push(c)
    list.unshift(d)
    expect([...list]).toEqual([d, b, a, c])
    expect(list.length).toBe(4)
  })

  test("disposer removes its own entry after a later push", () => {
    const list = new DisposableList<object>()
    const disposeA = list.push(a)
    const disposeB = list.push(b)

    disposeA()
    expect([...list]).toEqual([b])

    disposeB()
    expect([...list]).toEqual([])
  })

  test("disposer removes its own entry after a later unshift", () => {
    const list = new DisposableList<object>()
    const disposeA = list.unshift(a)
    const disposeB = list.unshift(b)

    disposeA()
    expect([...list]).toEqual([b])

    disposeB()
    expect([...list]).toEqual([])
  })

  test("delete removes the entry it was given", () => {
    const list = new DisposableList<object>()
    list.push(a)
    list.push(b)

    expect(list.delete(a)).toBe(true)
    expect([...list]).toEqual([b])
    expect(list.delete(a)).toBe(false)
  })

  test("delete removes an unshifted entry", () => {
    const list = new DisposableList<object>()
    list.push(a)
    list.unshift(b)

    expect(list.delete(b)).toBe(true)
    expect([...list]).toEqual([a])
    expect(list.delete(b)).toBe(false)
  })

  test("clear removes every entry and returns them in order", () => {
    const list = new DisposableList<object>()
    list.push(a)
    list.unshift(b)

    expect(list.clear()).toEqual([b, a])
    expect([...list]).toEqual([])
    expect(list.length).toBe(0)
  })
})
