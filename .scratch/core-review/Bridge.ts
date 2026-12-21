import { Cordis } from "@etsc/core"
import { Effect } from "effect"
import { type CompatContext, withRoot } from "../../test/compat/cordis/harness.ts"
import { check } from "./check.ts"

await withRoot(async (root) => {
  let generation = 0
  const mounted = await root.plugin((ctx: CompatContext) => {
    ctx.provide("db", ++generation)
  })
  const old = mounted.ctx
  await mounted.restart()
  try {
    old.set("db", "stale")
  } catch {
    // A closed context may explicitly reject the write.
  }
  try {
    await old.plugin((child: CompatContext) => {
      child.provide("late", true)
    })
  } catch {
    // A closed context may explicitly reject the mount.
  }
  check("B1", ["Closed", 2, false], [old.activeScope?.state._tag, root.get("db"), root.hasProvided("late")])
})

await withRoot(async (root) => {
  const seen: unknown[] = []
  const mounted = await root.plugin((ctx: CompatContext, config: unknown) => {
    seen.push(config)
    ctx.on("internal/update", async (next: unknown) => {
      await Promise.resolve()
      seen.push(next)
    })
  }, "old")
  await mounted.update("new")
  const saved = [mounted.config, mounted.effectiveConfig]
  await mounted.restart()
  check("B2", ["new", "new", "old", "new", "new"], [...saved, ...seen])
})

await withRoot(async (root) => {
  const mounted = await root.plugin(() => {})
  await mounted.dispose()
  let calls = 0
  let rejected = false
  try {
    mounted.ctx.on("internal/status", () => {
      calls++
    })
  } catch (error) {
    rejected = String(error).includes("inactive context")
  }
  const other = await root.plugin(() => {})
  await other.dispose()
  check("B3", [true, 0], [rejected, calls])
})

await withRoot(async (root) => {
  let applied = 0
  let cleaned = 0
  class Consumer extends Cordis.Service {
    constructor(ctx: CompatContext) {
      super(ctx, "consumer")
    }

    @Cordis.Inject("dep1")
    @Cordis.Inject("dep2")
    run() {
      applied++
      return () => {
        cleaned++
      }
    }
  }
  const mounted = await root.use(Consumer)
  const children = Effect.runSync(mounted.children)
  const settle = () => Promise.all(children.map((child) => (child as Cordis.CordisFiber).await()))
  root.provide("dep1", {})
  await settle()
  const early = applied
  root.provide("dep2", {})
  await settle()
  await mounted.dispose()
  check("B4", [0, 1, 1], [early, applied, cleaned])
})

await withRoot(async (root) => {
  let rejected = false
  try {
    root.plugin(() => {}, undefined, "notMounted", {
      entry() {
        throw new Error("invalid entry")
      }
    })
  } catch (error) {
    rejected = String(error).includes("invalid entry")
  }
  const remaining = Effect.runSync(root.fiber.children).map((child) => Effect.runSync(child.status))
  check("B5", [true, 0], [rejected, root.registry.size, ...remaining])
})

await withRoot(async (root) => {
  class Foo extends Cordis.Service {
    constructor(ctx: CompatContext) {
      super(ctx, "foo")
    }
  }
  await root.plugin(Foo)
  const foo = root.get("foo") as Foo & { test: number }
  let read: unknown
  let written: unknown
  root.accessor("foo.test", {
    get(receiver) {
      read = receiver
      return 10
    },
    set(_value, receiver) {
      written = receiver
      return true
    }
  })
  foo.test = 10
  void foo.test
  check("B6", [true, true], [read === foo, written === foo])
})

await withRoot(async (root) => {
  const parent = root.extend({ tag: 42 })
  const seen: unknown[] = []
  const read = (ctx: CompatContext) => {
    try {
      seen.push(Reflect.get(ctx, "tag"))
    } catch (error) {
      seen.push(String(error))
    }
  }
  await parent.use(read)
  await parent.inject([], read)
  await parent.isolate("foo").use(read)
  check("B7", [42, 42, 42], seen)
})

await withRoot(async (root) => {
  let calls = 0
  root.once("internal/status", () => {
    calls++
  })
  const mounted = await root.use(() => {})
  const afterMount = calls
  await root.parallel("internal/status", mounted, Cordis.FiberState.PENDING)
  check("B8", [1, 1], [afterMount, calls])
})
