/**
 * Cordis plugin(fn | { apply }) — childCtx + return disposer / inject.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

const Database = Plugin.service("database")<{ readonly query: (s: string) => string }>()
const DatabaseLive = Plugin.effect(Database, function*() {
  return { query: (s: string) => `ok:${s}` }
})

describe("ctx.plugin(fn | { apply })", () => {
  test("function plugin runs with config and childCtx fiber", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let seenConfig: unknown
      let seenFiber: Instance.Instance | undefined

      const mount = yield* Effect.promise(() =>
        ctx.plugin(
          (child: Context.Context, config: unknown) => {
            seenConfig = config
            seenFiber = child.fiber
          },
          { foo: "bar" },
          "fn-plugin"
        )
      )

      const node = mount
      expect(mount.name).toBe("fn-plugin")
      expect(seenConfig).toEqual({ foo: "bar" })
      expect(seenFiber).toBe(node)
      expect(seenFiber).not.toBe(ctx.fiber)
    })))
  })

  test("function return disposer runs on mount dispose", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0

      const mount = yield* Effect.promise(() =>
        ctx.plugin(() => () => {
          cleaned += 1
        })
      )

      expect(cleaned).toBe(0)
      yield* Instance.dispose(mount)
      expect(cleaned).toBe(1)
    })))
  })

  test("function plugin can use ctx.effect", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0

      const mount = yield* Effect.promise(() =>
        ctx.plugin((child: Context.Context) => {
          child.effect(() => () => {
            cleaned += 1
          })
        })
      )

      yield* Instance.dispose(mount)
      expect(cleaned).toBe(1)
    })))
  })

  test("{ apply } object plugin with inject waits for deps", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const launched = yield* App.launch(DatabaseLive, { name: "app" })
      const ctx = yield* Context.from(launched)
      let ran = false

      const mount = yield* Effect.promise(() =>
        ctx.plugin({
          name: "db-consumer",
          inject: ["database"],
          apply(child) {
            ran = true
            expect((child as any).database.query("x")).toBe("ok:x")
            child.provide("marker", { ok: true })
          }
        })
      )

      expect(mount.name).toBe("db-consumer")
      expect(ran).toBe(true)
      expect((ctx as any).marker.ok).toBe(true)
      expect(Exit.isSuccess(yield* Effect.exit(ctx.serviceRegistry.get(Plugin.service("marker")())))).toBe(
        true
      )
    })))
  })

  test("ctx.plugin options.inject holds a function plugin until another plugin provides the name", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let ran = false

      const held = yield* Effect.promise(() =>
        ctx.plugin(
          () => {
            ran = true
          },
          undefined,
          "held",
          { inject: ["late"] }
        )
      )
      expect(ran).toBe(false)
      expect(yield* held.status).toBe("Pending")

      yield* Effect.promise(() =>
        ctx.plugin(
          {
            apply(child) {
              child.provide("late", { ok: true })
            }
          },
          undefined,
          "provider"
        )
      )
      expect(ran).toBe(true)
      expect(yield* held.status).toBe("Active")
    })))
  })

  test("{ apply } provide clears on unload when deps lost", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const launched = yield* App.launch(DatabaseLive, { name: "app" })
      const ctx = yield* Context.from(launched)
      let cleaned = 0

      const mount = yield* Effect.promise(() =>
        ctx.plugin({
          inject: ["database"],
          apply(child) {
            child.provide("temp", { n: 1 })
            child.effect(() => () => {
              cleaned += 1
            })
          }
        })
      )
      const node = mount
      expect((ctx as any).temp.n).toBe(1)

      yield* ctx.serviceRegistry.unregister(Database)

      yield* Effect.gen(function*() {
        while ((yield* node.status) !== "Pending") {
          if ((yield* node.status) === "Failed") {
            return yield* Effect.die("Failed during unload")
          }
          yield* Effect.sleep("5 millis")
        }
      }).pipe(Effect.timeout("2 seconds"), Effect.orDie)

      expect(cleaned).toBe(1)
      expect((ctx as any).temp).toBeUndefined()
    })))
  })

  test("async apply return disposer", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0

      const mount = yield* Effect.promise(() =>
        ctx.plugin({
          async apply() {
            await Effect.runPromise(Effect.sleep("5 millis"))
            return () => {
              cleaned += 1
            }
          }
        })
      )

      yield* Instance.dispose(mount)
      expect(cleaned).toBe(1)
    })))
  })

  test("invalid component rejects", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const empty = yield* Effect.promise(() =>
        Promise.resolve().then(() => ctx.plugin({} as any)).then(
          () => "ok" as const,
          (e: unknown) => e
        )
      )
      expect(empty).toBeInstanceOf(Error)
      expect(String(empty)).toMatch(/expects a class, function, or/)

      const badApply = yield* Effect.promise(() =>
        Promise.resolve().then(() => ctx.plugin({ apply: {} } as any)).then(
          () => "ok" as const,
          (e: unknown) => e
        )
      )
      expect(badApply).toBeInstanceOf(Error)
      expect(String(badApply)).toMatch(/expects a class, function, or/)
    })))
  })
})
