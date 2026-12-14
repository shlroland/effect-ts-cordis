import { expect, test } from "bun:test"
import { withRoot } from "./harness.ts"

test("a string realm shadows an anonymous realm for reads, writes and inject", async () => {
  await withRoot(async (root) => {
    const outer = root.isolate("db")
    const inner = outer.isolate("db", "blue")
    const peer = root.isolate("db", "blue")
    outer.provide("db", "outer")
    peer.provide("db", "peer")
    expect(inner.get("db")).toBe("peer")
    inner.set("db", "inner")
    expect(outer.get("db")).toBe("outer")
    expect(peer.get("db")).toBe("inner")
    await inner.inject(["db"], (ctx) => {
      expect(Reflect.get(ctx, "db")).toBe("inner")
    })
  })
})

test("a string realm is an injection boundary", async () => {
  await withRoot(async (root) => {
    root.provide("cache", "default")
    root.isolate("cache", "blue").provide("cache", "blue")
    await root.inject(["cache"], async (ctx) => {
      await ctx.isolate("cache", "blue").use((child) => {
        expect(() => Reflect.get(child, "cache")).toThrow("without inject")
      })
    })
  })
})
