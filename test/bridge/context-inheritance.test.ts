import { Cordis } from "@etsc/core"
import { expect, test } from "bun:test"
import { type CompatContext, withRoot } from "../compat/cordis/harness.ts"

test("an associated accessor receives the service used for both reading and writing", async () => {
  await withRoot(async (root) => {
    class Profile extends Cordis.Service {
      constructor(ctx: CompatContext) {
        super(ctx, "profile")
      }
    }
    await root.plugin(Profile)
    const profile = root.get("profile") as Profile & { score: number }
    let read: unknown
    let written: unknown
    let score: unknown
    root.accessor("profile.score", {
      get(receiver) {
        read = receiver
        return score
      },
      set(value, receiver) {
        written = receiver
        score = value
        return true
      }
    })

    profile.score = 12
    expect(profile.score).toBe(12)
    expect(written).toBe(profile)
    expect(read).toBe(profile)
  })
})

test("use and inject receive properties from the context they are called on", async () => {
  await withRoot(async (root) => {
    await root.plugin((provider) => {
      provider.provide("db", "public")
    })
    const parent = root.extend({ tag: "tenant" })
    const children: Array<CompatContext> = []
    const capture = (ctx: CompatContext) => {
      children.push(ctx)
    }

    await parent.use(capture)
    await parent.inject(["db"], capture)
    const [direct, injected] = children
    expect(Reflect.get(direct!, "tag")).toBe("tenant")
    expect(Reflect.get(injected!, "tag")).toBe("tenant")
    expect(() => Reflect.get(direct!, "db")).toThrow("without inject")
    expect(Reflect.get(injected!, "db")).toBe("public")
  })
})

test("isolated mounts inherit extension properties without inheriting services from another realm", async () => {
  await withRoot(async (root) => {
    root.provide("db", "public")
    const reader = Symbol("reader")
    const parent = root.extend({
      tag: "outer",
      _label: "private",
      get [reader]() {
        return this
      }
    })
    const isolated = parent.isolate("db")
    const direct = await isolated.use(() => {})
    expect(Reflect.get(direct.ctx, "tag")).toBe("outer")
    expect(Reflect.get(direct.ctx, reader)).toBe(direct.ctx)
    expect(Reflect.get(direct.ctx, "_label")).toBe("private")
    expect(() => Reflect.get(direct.ctx, "db")).toThrow("without inject")

    const inner = isolated.extend({ tag: "inner" }).isolate("other")
    await inner.plugin((provider) => {
      provider.provide("db", "private")
    })
    const injected = await inner.inject(["db"], () => {})
    expect(Reflect.get(injected.ctx, "tag")).toBe("inner")
    expect(Reflect.get(injected.ctx, reader)).toBe(injected.ctx)
    expect(Reflect.get(injected.ctx, "db")).toBe("private")
    expect(root.get("db")).toBe("public")
  })
})

test("intercept and isolate preserve the service definition site across different callers", () =>
  withRoot(async (root) => {
    await root.plugin((ctx) => {
      ctx.provide("db", "database")
    })
    class Reader extends Cordis.Service {
      constructor(ctx: CompatContext) {
        super(ctx, "reader")
      }
      read() {
        return [this.ctx.isolate("other"), this.ctx.intercept("other", {})].map((ctx) => {
          try {
            return Reflect.get(ctx, "db")
          } catch (error) {
            if (error instanceof Error && error.message.includes("without inject")) return "undeclared"
            throw error
          }
        })
      }
    }
    class Admitted extends Reader {
      static inject = ["db"]
    }
    for (const plugin of [Reader, Admitted]) {
      const mounted = await root.plugin(plugin)
      const consumer = await root.inject(["reader"], () => {})
      const expected = plugin === Reader ? "undeclared" : "database"
      for (const ctx of [root, consumer.ctx]) {
        expect((ctx.get("reader") as Reader).read()).toEqual([expected, expected])
      }
      await consumer.dispose()
      await mounted.dispose()
    }
  }))

test("inherited extension properties use the original descriptor and the derived receiver", () =>
  withRoot(async (root) => {
    const label = Symbol("label")
    const parent = root.extend({
      tag: "outer",
      [label]: "symbol",
      get readonlyTag() {
        return this
      },
      set child(value: string) {
        Reflect.set(this, "tag", value)
      }
    })
    const derived = parent.isolate("db").intercept("db", {})
    expect("tag" in derived).toBe(true)
    expect(label in derived).toBe(true)
    expect(Reflect.get(derived, "readonlyTag")).toBe(derived)
    expect(Reflect.set(derived, "readonlyTag", null)).toBe(false)
    expect(Reflect.set(derived, "child", "inner")).toBe(true)
    expect(Reflect.get(derived, "tag")).toBe("inner")
    expect(Reflect.get(parent, "tag")).toBe("outer")
    expect(Reflect.set(derived, "tag", "edited")).toBe(true)
    expect(Reflect.get(derived, "tag")).toBe("edited")
    expect(Reflect.get(derived.isolate("more"), "tag")).toBe("edited")
  }))

test("empty extensions have their own metadata while sharing services and lifetime", () =>
  withRoot(async (root) => {
    const before = root.baseUrl
    const a = root.extend()
    const b = root.extend({})
    a.baseUrl = "file:///plugin-a"
    expect(root.baseUrl).toBe(before)
    expect(b.baseUrl).toBe(before)
    expect(a.baseUrl).toBe("file:///plugin-a")
    expect(a.fiber).toBe(root.fiber)
    expect(a[Cordis.Context.root]).toBe(root)
    a.provide("shared", 1)
    expect(b.get("shared")).toBe(1)
  }))
