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
