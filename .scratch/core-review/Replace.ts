import type { Cordis } from "@etsc/core"
import { Effect } from "effect"
import { withRoot } from "../../test/compat/cordis/harness.ts"
import { check } from "./check.ts"

await withRoot(async (root) => {
  let starts = 0
  const old = () => {}
  const next = () => {
    starts++
  }
  const mounted = await root.plugin(old, undefined, "held", { inject: ["late"] })
  root.registry.replace(old, next)
  await mounted.await()
  check("H1", ["Pending", ["late"], 0], [Effect.runSync(mounted.status), Object.keys(mounted.inject), starts])
})

await withRoot(async (root) => {
  await root.plugin((ctx) => {
    ctx.provide("db", "available")
  })
  const history: unknown[] = []
  const original = {
    inject: ["db"],
    apply(ctx: Cordis.Context) {
      history.push(Reflect.get(ctx, "db"))
      return () => {
        try {
          history.push(Reflect.get(ctx, "db"))
        } catch (error) {
          history.push(String(error))
        }
      }
    }
  }
  const mounted = await root.plugin(original)
  root.registry.replace(original, () => {
    history.push("new")
  })
  await mounted.await()
  check("H2", ["available", "available", "new"], history)
})

await withRoot(async (root) => {
  const old = () => {}
  const next = () => {}
  const a = await root.plugin(old)
  const b = await root.plugin(old)
  const stop = root.on("internal/replace", () => {
    throw new Error("listener")
  })
  try {
    root.registry.replace(old, next)
  } catch { /* Inspect membership after the error. */ }
  stop()
  await Promise.all([a.await(), b.await()])
  const indexed = new Set(Array.from(root.registry.values(), (runtime) => [...runtime.fibers]).flat())
  check("H3", [true, true], [indexed.has(a), indexed.has(b)])
})

await withRoot(async (root) => {
  const history: string[] = []
  const old = () => {
    history.push("old")
  }
  const next = () => {
    history.push("next")
  }
  const mounted = await root.plugin(old)
  root.registry.replace(old, next)
  await mounted.await()
  await root.isolate("other").plugin(old)
  check("H4", ["old", "next", "next"], history)
})

await withRoot(async (root) => {
  const history: unknown[] = []
  const original = {
    Config: () => "v1",
    apply(_: Cordis.Context, value: unknown) {
      history.push(value)
    }
  }
  const mounted = await root.plugin(original)
  root.registry.replace(original, { Config: () => "v2", apply: original.apply })
  await mounted.await()
  check("H5", ["v1", "v2"], history)
})
