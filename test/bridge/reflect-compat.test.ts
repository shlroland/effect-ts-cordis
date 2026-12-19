import { App, Cordis, Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { type CompatContext, withRoot } from "../compat/cordis/harness.ts"

test("plain mixin assignments update the source without leaving a context property", () =>
  withRoot(async (root) => {
    const source = { balance: 1 }
    root.provide("ledger", source)
    const dispose = root.mixin("ledger", ["balance"])
    expect(Reflect.set(root, "balance", 2)).toBe(true)
    expect(source.balance).toBe(2)
    expect(Reflect.get(root, "balance")).toBe(2)
    await dispose()
    expect("balance" in root).toBe(false)
    expect(Reflect.get(root, "balance")).toBeUndefined()
  }))

test("an associated mixin method sees its service receiver", () =>
  withRoot(async (root) => {
    class Profile extends Cordis.Service {
      tag = "profile"
      constructor(ctx: CompatContext) {
        super(ctx, "profile")
      }
    }
    await root.plugin(Profile)
    root.provide("helper", {
      read(this: { tag: string }) {
        return this.tag
      }
    })
    root.mixin("helper", { read: "profile.read" })
    const profile = root.get("profile") as Profile & { read(): string }
    expect(profile.read()).toBe("profile")
  }))

test("services and mixins cannot mask each other in either declaration order", () =>
  withRoot(async (root) => {
    root.provide("db", "db")
    root.provide("helper", { db: "other", field: "visible" })
    expect(() => root.mixin("helper", ["field", "db"])).toThrow("already declared")
    expect("field" in root).toBe(false)
    expect(Reflect.get(root, "db")).toBe(root.get("db"))
    const stop = root.mixin("helper", ["field"])
    expect(() => root.provide("field", "shadow")).toThrow("already declared")
    expect(Reflect.get(root, "field")).toBe("visible")
    await stop()
    root.provide("field", "unmasked")
    expect(root.get("field")).toBe("unmasked")
  }))

test("accessors and mixins respect existing native bindings", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const tag = Plugin.service("native")<string>()
    const app = yield* App.launch(Plugin.effect(tag, function*() {
      return "live"
    }))
    const root = yield* Cordis.Context.from(app)
    expect("native" in root).toBe(true)
    expect(() => root.accessor("native", { get: () => "other" })).toThrow("already declared")
    expect(() => root.mixin({ native: "other" }, ["native"])).toThrow("already declared")
    const blue = root.isolate("native", "blue")
    expect(() => blue.accessor("native", { get: () => "other" })).toThrow("already declared")
    expect(() => blue.mixin({ native: "other" }, ["native"])).toThrow("already declared")
    expect(Reflect.get(root, "native")).toBe("live")
  }))))

test("in reports the service declaration even after its implementation retires", () =>
  withRoot(async (root) => {
    expect("db" in root).toBe(false)
    const cleanup = root.provide("db", 42)
    expect("db" in root).toBe(true)
    await cleanup()
    expect("db" in root).toBe(true)
    expect(root.hasProvided("db")).toBe(false)
  }))

test("gateway reflection sees service declarations at notification time and live accessors only", () =>
  withRoot(async (root) => {
    const props = root.reflect.props
    const declared = () => Object.entries(props).filter(([, def]) => def?.type === "service").map(([name]) => name)
    const seen: Array<boolean> = []
    root.on("internal/service", (name) => {
      if (name === "db") seen.push(declared().includes(name))
    })
    const clean = root.provide("db", "value")
    const remove = root.accessor("invocation", { get: () => 1 })
    const undo = root.mixin({ method: () => 2 }, ["method"])
    expect(Object.hasOwn(props, "invocation")).toBe(true)
    expect("method" in props).toBe(true)
    expect(declared()).toContain("db")
    expect(declared()).not.toContain("method")
    await remove()
    await undo()
    await clean()
    expect(Object.hasOwn(props, "invocation")).toBe(false)
    expect("method" in props).toBe(false)
    expect(seen).toEqual([true, true])
    expect(declared()).toContain("db")
  }))

test("the service store lists implementations, owners and values across realm changes", () =>
  withRoot(async (root) => {
    const store = root.reflect.store
    const child = await root.plugin((ctx) => {
      ctx.provide("db", "public")
      ctx.isolate("other", "red").provide("other", "private")
    })
    const original = root[Cordis.Context.isolate].db!
    const visible = () => Object.getOwnPropertySymbols(store).map((key) => store[key])
    expect(Object.getOwnPropertySymbols(store)).toContain(original)
    expect(Object.hasOwn(store, original)).toBe(true)
    expect(original in store).toBe(true)
    expect(visible().map((impl) => [impl?.name, impl?.value])).toEqual([["db", "public"], ["other", "private"]])
    expect(store[original]?.ctx.fiber).toBe(child)
    child.ctx.set("db", "updated")
    expect(store[original]?.value).toBe("updated")
    const moved = Symbol("moved")
    store[moved] = store[original]!
    expect(store[moved]?.value).toBe("updated")
    expect(store[original]).toBeUndefined()
    expect(original in store).toBe(false)
    expect(Object.getOwnPropertySymbols(store)).toContain(moved)
    await child.dispose()
    expect(visible()).toEqual([])
  }))

test("reflect.props enumerates live native bindings in the reader's realm only", () =>
  withRoot(async (root) => {
    const tag = Plugin.service("native")<string>()
    const blue = root.isolate("native", "blue")
    await Effect.runPromise(root.serviceRegistry.provide(tag, "live"))
    expect(Object.hasOwn(root.reflect.props, "native")).toBe(true)
    expect(Object.keys(root.reflect.props)).toContain("native")
    expect(Object.keys(blue.reflect.props)).not.toContain("native")
    await Effect.runPromise(root.serviceRegistry.unregister(tag))
    expect(Object.keys(root.reflect.props)).not.toContain("native")
  }))

test("a reflected implementation keeps the context which provided the service in its private realm", () =>
  withRoot(async (root) => {
    const room = root.isolate("db")
    root.provide("db", "default")
    room.provide("db", "isolated")
    const key = room[Cordis.Context.isolate].db!
    const impl = root.reflect.store[key]!
    expect(impl.ctx.get("db")).toBe("isolated")
    expect(impl.ctx.fiber).toBe(root.fiber)
  }))

test("derived contexts can move a reflected binding read through another context in the same runtime", () =>
  withRoot(async (root) => {
    const target = root.isolate("db")
    const stop = root.provide("db", "live")
    const from = root[Cordis.Context.isolate].db!
    const to = target[Cordis.Context.isolate].db!
    const impl = root.reflect.store[from]!
    expect(Reflect.set(target.reflect.store, to, impl)).toBe(true)
    expect(root.get("db")).toBeUndefined()
    expect(target.get("db")).toBe("live")
    await stop()
    expect(target.get("db")).toBeUndefined()
  }))
