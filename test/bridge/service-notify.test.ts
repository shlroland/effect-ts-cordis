import { Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { type CompatContext, withRoot } from "../compat/cordis/harness.ts"

test("notify publishes current values only to the selected realm and global listeners", () =>
  withRoot(async (root) => {
    const blue = root.isolate("db", "blue")
    const seen: Array<unknown> = []
    const elsewhere: Array<unknown> = []
    const global: Array<unknown> = []
    blue.on("internal/service", (name, value) => {
      if (name === "db") seen.push(value)
    })
    root.on("internal/service", (name, value) => {
      if (name === "db") elsewhere.push(value)
    })
    root.on("internal/service", (name, value) => {
      if (name === "db") global.push(value)
    }, { global: true })
    const stop = blue.provide("db", 1)
    expect(seen).toEqual([1])
    blue.set("db", 2)
    blue.reflect.notify(["db"])
    await stop()
    await stop()
    expect(seen).toEqual([1, 2, undefined])
    expect(elsewhere).toEqual([])
    expect(global).toEqual(seen)
  }))

test("a plugin publishes after setup, on leaving Active and on withdrawal", () =>
  withRoot(async (root) => {
    const trace: Array<unknown> = []
    root.on("internal/service", (name, value) => {
      if (name === "db") trace.push(value)
    })
    const provider = await root.plugin((ctx) => {
      ctx.provide("db", 1)
      trace.push("setup")
      ctx.set("db", 2)
      return () => {
        trace.push("cleanup")
      }
    })
    trace.push("active")
    await provider.dispose()
    expect(trace).toEqual(["setup", 2, "active", 2, "cleanup", undefined])
  }))

test("retiring an old generation cannot announce a newer service as gone", () =>
  withRoot(async (root) => {
    const seen: Array<unknown> = []
    root.on("internal/service", (name, value) => {
      if (name === "db") seen.push(value)
    })
    const first = root.provide("db", 1)
    const second = root.provide("db", 2)
    await first()
    expect(seen).toEqual([1, 2])
    await second()
    expect(seen).toEqual([1, 2, undefined])
  }))

test("loader notify filters can select listeners across a realm change", () =>
  withRoot(async (root) => {
    const target = root.isolate("db")
    const seen: Array<unknown> = []
    const observe = (name: string, value: unknown) => {
      if (name === "db") seen.push(value)
    }
    root.provide("db", 42)
    root.on("internal/service", () => {
      seen.push("unexpected")
    })
    target.on("internal/service", observe)
    root.reflect.notify(["db"], (ctx, name) => ctx === target && name === "db")
    expect(seen).toEqual([42])
  }))

test("a blocked second move announces retirement in the actual realm of the binding", () =>
  withRoot(async (root) => {
    const first = root.isolate("db", "first")
    const second = root.isolate("db", "second")
    const third = root.isolate("db", "third")
    const provider = await first.plugin((ctx) => {
      ctx.provide("db", 42)
    })
    third.provide("db", 99)
    const registry = root.serviceRegistry
    const tag = Plugin.service("db")()
    const { generation } = Option.getOrThrow(Effect.runSync(registry.lookupBinding(tag, "first")))
    Effect.runSync(registry.moveBinding(tag.key, "first", "second", generation))
    Effect.runSync(registry.moveBinding(tag.key, "second", "third", generation))
    expect(second.get("db")).toBe(42)
    const seen: Array<unknown> = []
    const observed: Array<unknown> = []
    second.on("internal/service", function(this: CompatContext, name, value) {
      if (name !== "db") return
      seen.push(value)
      observed.push(this.get("db"))
    })
    third.on("internal/service", () => {
      seen.push("unexpected")
    })
    await provider.dispose()
    expect(seen).toEqual([42, undefined])
    expect(observed).toEqual([42, undefined])
    expect(second.get("db")).toBeUndefined()
    expect(third.get("db")).toBe(99)
  }))
