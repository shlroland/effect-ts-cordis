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
