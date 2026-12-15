import { Cordis } from "@etsc/core"
import { expect, test } from "bun:test"

test("composeError preserves sync and async results and attaches the loader's frames only on failure", async () => {
  let calls = 0
  const frames = () => {
    calls++
    return ["    at loader (config.ts:1:1)"]
  }
  expect(Cordis.composeError(() => 1, frames)).toBe(1)
  expect(await Cordis.composeError(async () => 2, frames)).toBe(2)
  expect(calls).toBe(0)
  const failure = new Error("import failed")
  await expect(Cordis.composeError(async () => {
    await Promise.resolve()
    throw failure
  }, frames)).rejects.toBe(failure)
  expect(failure.stack).toContain("at loader (config.ts:1:1)")
  expect(calls).toBe(1)
})

test("composeError respects an offset without dropping the error message", () => {
  const failure = new Error("bad entry")
  const run = () =>
    Cordis.composeError((info) => {
      info.offset = 1
      info.error.stack = "Error\n    at source\n    at boundary"
      failure.stack = "Error: bad entry\n    at plugin\n    at inner\n    at boundary\n    at outer"
      throw failure
    }, () => ["    at loader"])
  expect(run).toThrow("bad entry")
  expect(failure.stack).toBe("Error: bad entry\n    at plugin\n    at loader")
})

for (const kind of ["readonly", "supplier", "missing"] as const) {
  test(`composing a stack cannot replace the original loader error (${kind})`, async () => {
    const failure = new Error("entry error")
    if (kind === "readonly") Object.defineProperty(failure, "stack", { value: "original", writable: false })
    if (kind === "missing") Object.defineProperty(failure, "stack", { value: 123 })
    const frames = () => {
      if (kind === "supplier") throw new Error("retrieving stack failed")
      return ["    at loader"]
    }
    await expect(Cordis.composeError(async () => {
      throw failure
    }, frames)).rejects.toBe(failure)
  })
}
