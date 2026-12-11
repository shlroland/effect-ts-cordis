import { mountNative } from "../utils/run.ts"
/**
 * S6.R2 / R3 — ctx.plugin(Class) mounts under Instance.use; Service disposers follow activeScope.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { Inject } from "../../packages/core/src/bridge/internal/fiberInject.ts"
import { Service, symbols } from "../../packages/core/src/bridge/Service.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Greeter {
  readonly greet: (who: string) => string
}

const Database = Plugin.service("database")<Db>()
const GreeterTag = Plugin.service("greeter")<Greeter>()

const DatabaseLive = Plugin.effect(Database, function*() {
  return { query: (sql: string) => `ok:${sql}` } satisfies Db
})

class GreeterService extends Service {
  static override readonly provide = "greeter"
  static inject = ["database"]

  greet(who: string) {
    return `hello ${who} via ${(this.ctx as any).database.query("ping")}`
  }
}

class StandaloneCounter extends Service {
  static override readonly provide = "counter"
  n = 0
  inc() {
    this.n += 1
  }
}

describe("ctx.plugin(Class) (S6.R2)", () => {
  test("class decorators preserve inherited dependencies and wait for each service", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make

      @Inject("database")
      class DecoratedGreeter extends StandaloneCounter {}

      @Inject("timer")
      class ReloadableGreeter extends DecoratedGreeter {}

      const mount = ctx.plugin(ReloadableGreeter)
      yield* Effect.promise(() => mount.await())
      expect(ctx.get("counter")).toBeUndefined()

      ctx.provide("timer", {})
      yield* Effect.promise(() => mount.await())
      expect(ctx.get("counter")).toBeUndefined()

      ctx.provide("database", {})
      yield* Effect.promise(() => mount.await())
      expect(ctx.get("counter")).toBeInstanceOf(ReloadableGreeter)
      expect(Inject.resolve(Reflect.get(DecoratedGreeter, "inject"))).toEqual({ database: null })
      expect(ctx.registry.resolve(ReloadableGreeter)).toBe(ReloadableGreeter)
    })))
  })

  test("class with inject waits for facade/native deps then registers service", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const launched = yield* App.launch(DatabaseLive, { name: "app" })
      const ctx = yield* Context.from(launched)

      const mount = yield* Effect.promise(() => ctx.plugin(GreeterService))
      expect(mount.name).toBe("GreeterService")

      const greeter = (ctx as any).greeter as GreeterService
      expect(greeter).toBeInstanceOf(GreeterService)
      expect(greeter.greet("world")).toBe("hello world via ok:ping")
      expect((yield* ctx.serviceRegistry.get(GreeterTag)).greet("x")).toBe("hello x via ok:ping")
    })))
  })

  test("class without inject mounts immediately", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      yield* Effect.promise(() => ctx.plugin(StandaloneCounter))

      const counter = (ctx as any).counter as StandaloneCounter
      expect(counter).toBeInstanceOf(StandaloneCounter)
      counter.inc()
      expect(counter.n).toBe(1)
    })))
  })

  test("PluginGraph overload still works", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const mount = yield* mountNative(ctx, DatabaseLive, "db")
      expect(mount.name).toBe("db")
      expect((yield* ctx.serviceRegistry.get(Database)).query("z")).toBe("ok:z")
    })))
  })

  test("disposing plugin mount clears class Service from bag + Registry (R3)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const rootOnly = new StandaloneCounter(ctx, "rootCounter")
      const mount = yield* Effect.promise(() => ctx.plugin(StandaloneCounter))

      expect((ctx as any).counter).toBeInstanceOf(StandaloneCounter)
      expect((ctx as any).rootCounter[symbols.original]).toBe(rootOnly)
      expect(Exit.isSuccess(yield* Effect.exit(ctx.serviceRegistry.get(Plugin.service("counter")())))).toBe(true)

      yield* Instance.dispose(mount)

      expect((ctx as any).counter).toBeUndefined()
      expect(Exit.isFailure(yield* Effect.exit(ctx.serviceRegistry.get(Plugin.service("counter")())))).toBe(true)
      // Standalone Service on root stays until fiber dispose.
      expect((ctx as any).rootCounter[symbols.original]).toBe(rootOnly)
    })))
  })

  test("deps lost unloads class Service via activeScope (R3)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const launched = yield* App.launch(DatabaseLive, { name: "app" })
      const ctx = yield* Context.from(launched)

      const mount = yield* Effect.promise(() => ctx.plugin(GreeterService))
      const child = mount
      expect((ctx as any).greeter).toBeInstanceOf(GreeterService)

      // Unregister upstream → supervise Unloading → close activeScope → provide finalizer.
      yield* ctx.serviceRegistry.unregister(Database)

      yield* Effect.gen(function*() {
        while ((yield* child.status) !== "Pending") {
          if ((yield* child.status) === "Failed") {
            return yield* Effect.die("greeter Failed during unload")
          }
          yield* Effect.sleep("5 millis")
        }
      }).pipe(Effect.timeout("2 seconds"), Effect.orDie)

      expect((ctx as any).greeter).toBeUndefined()
      expect(Exit.isFailure(yield* Effect.exit(ctx.serviceRegistry.get(GreeterTag)))).toBe(true)
    })))
  })
})
