import { Cordis, MountSettings } from "@etsc/core"
import { expect, test } from "bun:test"
import { type CompatContext, withRoot } from "../compat/cordis/harness.ts"

class Probe extends Cordis.Service {
  constructor(ctx: CompatContext) {
    super(ctx, "probe")
  }
  config() {
    return (Reflect.get(this, Cordis.Service.resolveIntercept) as () => Record<string, unknown>).call(this)
  }
}

test("a consumer mounted inside a realm keeps its own inject config", () =>
  withRoot(async (root) => {
    const values: Array<unknown> = []
    for (const ctx of [root, root.isolate("probe"), root.isolate("probe", "blue")]) {
      await ctx.use(Probe)
      await ctx.intercept("probe", { b: 2 }).inject({ probe: { a: 1, b: 1 } }, (consumer) => {
        values.push((consumer.get("probe") as Probe).config())
      })
    }
    expect(values).toEqual(Array.from({ length: 3 }, () => ({ a: 1, b: 2 })))
  }))

test("the default bridge merge preserves the same own keys as MountSettings", () =>
  withRoot(async (root) => {
    await root.use(Probe)
    const ctx = root.intercept("probe", { ["__proto__"]: { enabled: true } })
    const config = (ctx.get("probe") as Probe).config()
    expect(Object.hasOwn(config, "__proto__")).toBe(true)
    expect("enabled" in config).toBe(false)
    expect(config).toEqual(MountSettings.resolveConfig(ctx.mountSettings, "probe"))
  }))

test("an explicit mount snapshot replaces inherited realms for reads, writes and child mounts", () =>
  withRoot(async (root) => {
    const anonymous = root.isolate("db")
    const blue = root.isolate("db", "blue")
    root.provide("db", "default")
    anonymous.provide("db", "anonymous")
    blue.provide("db", "blue")
    const inner = anonymous.extend({ mountSettings: blue.mountSettings })
    expect(inner.get("db")).toBe("blue")
    inner.set("db", "edited")
    expect(blue.get("db")).toBe("edited")
    expect(anonymous.get("db")).toBe("anonymous")
    expect(inner.extend({ mountSettings: anonymous.mountSettings }).get("db")).toBe("anonymous")
    expect(anonymous.extend({ mountSettings: root.mountSettings }).get("db")).toBe("default")
    let value: unknown
    await inner.inject(["db"], (ctx) => {
      value = Reflect.get(ctx, "db")
    })
    expect(value).toBe("edited")
  }))

test("an override cannot reuse an inject declaration across realms", () =>
  withRoot(async (root) => {
    const blue = root.isolate("db", "blue")
    root.provide("db", "default")
    blue.provide("db", "blue")
    const consumer = await root.inject(["db"], () => {})
    const other = consumer.ctx.extend({ mountSettings: blue.mountSettings })
    expect(() => Reflect.get(other, "db")).toThrow("without inject")
    const same = consumer.ctx.extend({ mountSettings: root.mountSettings })
    expect(Reflect.get(same, "db")).toBe("default")
  }))

test("a retained registry from a derived context exposes a live size", () =>
  withRoot(async (root) => {
    const registry = root.extend({ tag: 42 }).registry
    const mounted = await registry.plugin(() => {})
    expect(registry.size).toBe(1)
    expect([...registry.values()]).toHaveLength(registry.size)
    await mounted.dispose()
    expect(registry.size).toBe(0)
  }))

test("a loader table affects provide, set, reflection, assignment and mounting in the same realm", () =>
  withRoot(async (root) => {
    const key: typeof Cordis.Context.isolate = Cordis.Context.isolate
    const realms = Object.assign(Object.create(root[key]), { db: Symbol("private"), cache: Symbol("cache") })
    const child = root.extend({ [key]: realms, tag: "tenant" })
    child.provide("db", "initial")
    expect(root.get("db")).toBeUndefined()
    expect(child.get("db")).toBe("initial")
    root.provide("db", "public")
    child.set("db", "edited")
    expect(child.get("db")).toBe("edited")
    expect(Reflect.set(child, "db", "private")).toBe(true)
    expect(root.get("db")).toBe("public")
    child.reflect.provide("cache", "local")
    expect(root.get("cache")).toBeUndefined()
    const notes: Array<unknown> = []
    child.on("internal/service", (_name, value) => notes.push(value))
    child.reflect.notify(["db"])
    expect(notes).toEqual(["private"])
    const consumer = await child.inject(["db", "cache"], () => {})
    expect(consumer.ctx.get("db")).toBe("private")
    expect(consumer.ctx.get("cache")).toBe("local")
    expect(Reflect.get(consumer.ctx, "tag")).toBe("tenant")
  }))

test("returning to the root's isolate symbol selects its registry binding for reads, writes and inject", () =>
  withRoot(async (root) => {
    root.provide("db", "public")
    const key: typeof Cordis.Context.isolate = Cordis.Context.isolate
    const original = root[key].db!
    const privateRoom = root.isolate("db")
    privateRoom.provide("db", "private")
    const realms = Object.assign(Object.create(privateRoom[key]), { db: original })
    for (const ctx of [privateRoom.isolate("db", original), privateRoom.extend({ [key]: realms })]) {
      expect(ctx[key].db).toBe(original)
      expect(ctx.get("db")).toBe("public")
      const reader = await ctx.inject(["db"], () => {})
      expect(Reflect.get(reader.ctx, "db")).toBe("public")
      ctx.set("db", "changed")
      expect(root.get("db")).toBe("changed")
      expect(privateRoom.get("db")).toBe("private")
      root.set("db", "public")
    }
  }))

test("loader and context intercepts merge in nesting order and remain visible via the intercept table", () =>
  withRoot(async (root) => {
    await root.plugin(Probe)
    const key: typeof Cordis.Context.intercept = Cordis.Context.intercept
    const outer = root.intercept("probe", { base: true, color: "base" })
    const table = Object.assign(Object.create(outer[key]), { probe: { color: "red", fromLoader: 1 } })
    const middle = outer.extend({ [key]: table })
    const inner = middle.intercept("probe", { color: "blue", more: true })
    const config = (ctx: CompatContext) => (ctx.get("probe") as Probe).config()
    expect(config(middle)).toEqual({ base: true, color: "red", fromLoader: 1 })
    expect(config(inner)).toEqual({ base: true, color: "blue", fromLoader: 1, more: true })
    expect(inner[key].probe).toEqual({ color: "blue", more: true })
    table.probe = { color: "green", fromLoader: 2 }
    expect(config(inner)).toEqual({ base: true, color: "blue", fromLoader: 2, more: true })
  }))

test("a non-enumerable loader isolate is used for writing and injecting as well as reading", () =>
  withRoot(async (root) => {
    root.provide("db", "public")
    const table = Object.create(root[Cordis.Context.isolate], { db: { value: Symbol("tenant") } })
    const child = root.extend({ [Cordis.Context.isolate]: table })
    child.provide("db", "private")
    child.set("db", "tenant")
    expect(root.get("db")).toBe("public")
    expect(child.get("db")).toBe("tenant")
    const consumer = await child.inject(["db"], () => {})
    expect(Reflect.get(consumer.ctx, "db")).toBe("tenant")
    expect(child.extend({ mountSettings: root.mountSettings }).get("db")).toBe("public")
  }))
