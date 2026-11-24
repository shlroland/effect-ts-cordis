/**
 * S6.R2 — ctx.plugin(Class) mounts under Instance.use like a PluginGraph.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../src/bridge/Context.ts"
import { Service } from "../../src/bridge/Service.ts"
import * as Plugin from "../../src/engine/Plugin.ts"
import * as App from "../../src/runtime/App.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Greeter {
  readonly greet: (who: string) => string
}

const Database = Plugin.service<Db>("database")
const GreeterTag = Plugin.service<Greeter>("greeter")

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
  test("class with inject waits for facade/native deps then registers service", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const launched = yield* App.launch(DatabaseLive, { name: "app" })
      const ctx = yield* Context.from(launched)

      const mount = yield* Effect.promise(() => ctx.plugin(GreeterService))
      expect(mount.name).toBe("GreeterService")

      const greeter = (ctx as any).greeter as GreeterService
      expect(greeter).toBeInstanceOf(GreeterService)
      expect(greeter.greet("world")).toBe("hello world via ok:ping")
      expect((yield* ctx.registry.get(GreeterTag)).greet("x")).toBe("hello x via ok:ping")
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
      const mount = yield* Effect.promise(() => ctx.plugin(DatabaseLive, "db"))
      expect(mount.name).toBe("db")
      expect((yield* ctx.registry.get(Database)).query("z")).toBe("ok:z")
    })))
  })
})
