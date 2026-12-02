/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/shadow.spec.ts
 * Compat C2b — use/def shadow Context pairing via getTraceable.
 */
import { describe, expect, test } from "bun:test"
import type { Context } from "../../../packages/core/src/bridge/internal/core/types.ts"
import { contextIsolate } from "../../../packages/core/src/bridge/internal/core/types.ts"
import { Service, symbols } from "../../../packages/core/src/bridge/Service.ts"
import { type CompatContext, createRoot, destroyRoot } from "./harness.ts"

describe("Traceable caller", () => {
  test("keeps caller metadata separate from the service shadow", async () => {
    let innerOrigin: Context
    let outerOrigin: Context

    class Inner extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "inner")
        innerOrigin = ctx
      }

      inspect() {
        return {
          caller: (this as any)[symbols.caller] as Context,
          shadow: (this as any).ctx[symbols.shadow] as Context
        }
      }
    }

    class Outer extends Service {
      static inject = ["inner"]

      constructor(ctx: CompatContext) {
        super(ctx, "outer")
        outerOrigin = ctx
      }

      inspect() {
        const result = ((this as any).ctx["inner"] as Inner).inspect()
        return {
          ...result,
          outerShadow: (this as any).ctx[symbols.shadow] as Context
        }
      }
    }

    const root = await createRoot()
    try {
      await root.use(Inner)
      await root.use(Outer)

      let result!: ReturnType<Outer["inspect"]>
      await root.inject(
        ["outer"],
        ((ctx: CompatContext) => {
          result = (ctx as any)["outer"].inspect()
        }) as any
      )

      expect(result.caller).toBe(outerOrigin!)
      expect(result.shadow).toBe(innerOrigin!)
      expect(result.outerShadow).toBe(outerOrigin!)

      const direct = (root as any)["outer"].inspect()
      expect(direct.caller).toBe(outerOrigin!)
      expect(direct.shadow).toBe(innerOrigin!)
      expect(direct.outerShadow).toBe(outerOrigin!)
    } finally {
      await destroyRoot(root)
    }
  })

  test("applies the service inject when entered from root", async () => {
    class Inner extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "inner")
      }

      hello() {
        return "hello"
      }
    }

    class Outer extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "outer")
      }

      probe() {
        return ((this as any).ctx["inner"] as Inner).hello()
      }
    }

    const root = await createRoot()
    try {
      await root.use(Inner)
      await root.use(Outer)

      const message = "cannot get property \"inner\" without inject"
      expect(() => (root as any)["outer"].probe()).toThrow(message)
      await root.inject(
        ["outer"],
        ((ctx: CompatContext) => {
          expect(() => (ctx as any)["outer"].probe()).toThrow(message)
        }) as any
      )
    } finally {
      await destroyRoot(root)
    }
  })

  test("resolves dependencies through a captured shadow", async () => {
    class Inner extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "inner")
      }

      hello() {
        return "hello"
      }
    }

    class Holder {
      [Service.tracker] = {
        property: "ctx"
      }

      constructor(public ctx: Context) {}

      probe() {
        return [
          ((this.ctx as any)["outer"] as Outer).tag(),
          ((this.ctx as any)["inner"] as Inner).hello()
        ]
      }

      depth() {
        let depth = 0
        let cursor: any = this.ctx
        while (cursor?.[symbols.shadow]) {
          depth += 1
          cursor = cursor[symbols.shadow]
        }
        return depth
      }
    }

    class Outer extends Service {
      static inject = ["inner"]

      constructor(ctx: CompatContext) {
        super(ctx, "outer")
      }

      tag() {
        return "outer"
      }

      create() {
        return new Holder((this as any).ctx)
      }
    }

    const root = await createRoot()
    try {
      await root.use(Inner)
      await root.use(Outer)

      expect(((root as any)["outer"] as Outer).create().probe()).toEqual(["outer", "hello"])
      expect(((root as any)["outer"] as Outer).create().depth()).toBe(1)
      await root.inject(
        ["outer"],
        ((ctx: CompatContext) => {
          expect(((ctx as any)["outer"] as Outer).create().probe()).toEqual(["outer", "hello"])
          expect(((ctx as any)["outer"] as Outer).create().depth()).toBe(1)
        }) as any
      )
    } finally {
      await destroyRoot(root)
    }
  })

  test("resolves same-name own provisions at their definition sites", async () => {
    const first = Symbol("first")
    const second = Symbol("second")

    class Probe extends Service {
      constructor(ctx: CompatContext, public tag: string) {
        super(ctx, "foo")
      }

      inspect() {
        return [(this.ctx as any).foo.tag, (this.ctx as any)[contextIsolate].foo]
      }
    }

    class Relay extends Service {
      static inject = ["foo"]

      constructor(ctx: CompatContext) {
        super(ctx, "relay")
      }

      inspect() {
        return (this.ctx as any).foo.inspect()
      }
    }

    const root = await createRoot()
    try {
      await root.use((ctx: CompatContext) => {
        const probes = [
          new Probe(ctx.isolate("foo", first), "first"),
          new Probe(ctx.isolate("foo", second), "second")
        ]
        expect(probes.map((probe) => probe.tag)).toEqual(["first", "second"])
      })
      await root.isolate("foo", first).use(Relay)
      expect(((root.isolate("foo", second) as any)["relay"] as Relay).inspect()).toEqual(["first", second])
      expect((root.isolate("foo", second) as any).foo.inspect()).toEqual(["second", second])
    } finally {
      await destroyRoot(root)
    }
  })

  test("keeps unchecked access for services provided on the root ctx", async () => {
    class Inner extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "inner")
      }

      hello() {
        return "hello"
      }
    }

    class Rooted {
      [Service.tracker] = {
        property: "ctx"
      }

      constructor(public ctx: Context) {}

      probe() {
        return ((this.ctx as any)["inner"] as Inner).hello()
      }
    }

    const root = await createRoot()
    try {
      await root.use(Inner)
      root.provide("rooted", new Rooted(root))

      expect(((root as any)["rooted"] as Rooted).probe()).toBe("hello")
    } finally {
      await destroyRoot(root)
    }
  })

  test("exposes the caller without preserving shadow for noShadow services", async () => {
    let outerOrigin: Context

    class Probe {
      [Service.tracker] = {
        property: "ctx",
        noShadow: true
      }

      constructor(public ctx: Context) {}

      inspect() {
        return {
          caller: (this as any)[symbols.caller] as Context,
          shadow: (this as any).ctx[symbols.shadow] as Context | undefined
        }
      }
    }

    class Outer extends Service {
      static inject = ["probe"]

      constructor(ctx: CompatContext) {
        super(ctx, "outer")
        outerOrigin = ctx
      }

      inspect() {
        return ((this as any).ctx["probe"] as Probe).inspect()
      }
    }

    const root = await createRoot()
    try {
      root.provide("probe", new Probe(root))
      await root.use(Outer)

      let result!: ReturnType<Outer["inspect"]>
      await root.inject(
        ["outer"],
        ((ctx: CompatContext) => {
          result = (ctx as any)["outer"].inspect()
        }) as any
      )

      expect(result.caller).toBe(outerOrigin!)
      expect(result.shadow).toBeUndefined()
    } finally {
      await destroyRoot(root)
    }
  })

  test("exposes the caller to callable services", async () => {
    let outerOrigin: Context

    class Callable extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "callable")
      }

      protected [Service.invoke]() {
        return (this as any)[symbols.caller] as Context
      }
    }

    class Outer extends Service {
      static inject = ["callable"]

      constructor(ctx: CompatContext) {
        super(ctx, "outer")
        outerOrigin = ctx
      }

      call() {
        return ((this as any).ctx["callable"] as () => Context)()
      }
    }

    const root = await createRoot()
    try {
      await root.use(Callable)
      await root.use(Outer)

      let caller!: Context
      await root.inject(
        ["outer"],
        ((ctx: CompatContext) => {
          caller = (ctx as any)["outer"].call()
        }) as any
      )

      expect(caller).toBe(outerOrigin!)
    } finally {
      await destroyRoot(root)
    }
  })

  test("strips service shadow before creating components", async () => {
    class Loader extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "loader")
      }

      load(component: any) {
        return (this as any).ctx.use(component)
      }
    }

    class Server extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "server")
      }
    }

    let injected = false
    function Consumer(ctx: CompatContext) {
      return ctx.inject(
        ["server"],
        (({ server }: any) => {
          injected = server instanceof Server
        }) as any
      )
    }

    const root = await createRoot()
    try {
      await root.use(Loader)
      await root.inject(
        ["loader"],
        (async (ctx: CompatContext) => {
          const loader = (ctx as any)["loader"]
          await loader.load(Server)
          await loader.load(Consumer)
        }) as any
      )

      expect(injected).toBe(true)
    } finally {
      await destroyRoot(root)
    }
  })

  test("keeps the def site when a service derives from its own ctx", async () => {
    let outerOrigin: Context

    class Inner extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "inner")
      }

      inspect() {
        return (this as any)[symbols.caller] as Context
      }
    }

    class Outer extends Service {
      static inject = ["inner"]

      constructor(ctx: CompatContext) {
        super(ctx, "outer")
        outerOrigin = ctx
      }

      derive() {
        const derived = (this as any).ctx.extend({ tag: "derived" })
        return {
          tag: (derived as any).tag,
          caller: ((derived as any)["inner"] as Inner).inspect()
        }
      }
    }

    const root = await createRoot()
    try {
      await root.plugin(Inner)
      await root.plugin(Outer)

      let result!: ReturnType<Outer["derive"]>
      await root.inject(
        ["outer"],
        ((ctx: CompatContext) => {
          result = ((ctx as any)["outer"] as Outer).derive()
        }) as any
      )

      expect(result.tag).toBe("derived")
      expect(result.caller).toBe(outerOrigin!)
    } finally {
      await destroyRoot(root)
    }
  })
})
