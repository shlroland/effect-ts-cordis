/**
 * App.launch — Registry.layer + Instance.use + await children Active.
 */
import { describe, expect, test } from "bun:test"
import { Context, Effect } from "effect"
import type * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

interface Bot {
  readonly ready: true
  readonly ping: () => string
}

const Database = Plugin.service("database")<Db>()
const Logger = Plugin.service("logger")<Log>()
const BotTag = Plugin.service("bot")<Bot>()

const DatabaseLive = Plugin.effect(Database, function*() {
  return { query: (sql: string) => `ok:${sql}` } satisfies Db
})

const LoggerLive = Plugin.effect(Logger, function*() {
  return { info: (_msg: string) => undefined } satisfies Log
})

const BotLive = Plugin.effect(BotTag, function*() {
  const db = yield* Database
  const log = yield* Logger
  log.info("bot boot")
  return {
    ready: true as const,
    ping: () => db.query("ping")
  } satisfies Bot
}).pipe(Plugin.requires([Database, Logger]))

const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

describe("App.launch", () => {
  test("passes a host service to supervised plugin bodies", async () => {
    const Host = Context.Service<{ readonly prefix: string }>("test/host")
    const hostConfigured = Plugin.effect(Database, function*() {
      const host = yield* Host
      return { query: (sql: string) => host.prefix + sql }
    })

    const value = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const launched = yield* App.launch(hostConfigured)
        return (yield* launched.registry.get(Database)).query("ping")
      })).pipe(Effect.provideService(Host, { prefix: "host:" }))
    )

    expect(value).toBe("host:ping")
  })

  test("mounts a composed graph, awaits Active, and disposes when Scope closes", async () => {
    let root: Instance.Instance | undefined
    let children: ReadonlyArray<Instance.Instance> = []

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const launched = yield* App.launch(AppLive, { name: "app" })
      root = launched.root
      children = yield* root.children

      expect(root.name).toBe("app")
      expect(children.map((c) => c.name).toSorted()).toEqual(["bot", "database", "logger"])
      for (const child of children) {
        expect(yield* child.status).toBe("Active")
      }

      expect((yield* launched.registry.get(Database)).query("x")).toBe("ok:x")
      expect((yield* launched.registry.get(BotTag)).ping()).toBe("ok:ping")
      expect((yield* launched.registry.get(BotTag)).ready).toBe(true)
    })))

    expect(root).toBeDefined()
    expect(await Effect.runPromise(root!.status)).toBe("Disposed")
    for (const child of children) {
      expect(await Effect.runPromise(child.status)).toBe("Disposed")
    }
  })

  test("times out when requirements never become Active", async () => {
    const error = await Effect.runPromise(
      Effect.scoped(
        Effect.flip(App.launch(BotLive, { name: "bot", within: "50 millis" }))
      )
    )
    expect(error).toBeInstanceOf(App.LaunchTimeout)
    if (!(error instanceof App.LaunchTimeout)) {
      return
    }
    expect(error._tag).toBe("LaunchTimeout")
    expect(error.name).toBe("bot")
    expect(error.within).toBe("50 millis")
  })

  test("a launch timeout closes a Loading consumer before its provider", async () => {
    const cleanups: Array<string> = []
    const provider = Plugin.effect(Database, function*() {
      yield* Effect.addFinalizer(() => Effect.sync(() => cleanups.push("database")))
      return { query: (sql: string) => sql }
    })
    const consumer = Plugin.effect(BotTag, function*() {
      yield* Database
      yield* Effect.addFinalizer(() => Effect.sync(() => cleanups.push("bot")))
      return yield* Effect.never
    }).pipe(Plugin.requires([Database]))

    const error = await Effect.runPromise(Effect.flip(Effect.scoped(
      App.launch(Plugin.merge(provider, consumer), { within: "100 millis" })
    )))
    expect(error).toBeInstanceOf(App.LaunchTimeout)
    expect(error.name).toBe("bot")
    expect(cleanups).toEqual(["bot", "database"])
  })

  test("fails with ChildFailed when a child lands in Failed", async () => {
    const Boom = Plugin.service("boom")<{ ok: true }>()
    const BoomLive = Plugin.effect(Boom, function*() {
      return yield* Effect.fail({ _tag: "BootFailed" as const })
    })

    const error = await Effect.runPromise(
      Effect.scoped(
        Effect.flip(App.launch(BoomLive, { name: "boom", within: "500 millis" }))
      )
    )
    expect(error).toBeInstanceOf(App.ChildFailed)
    if (!(error instanceof App.ChildFailed)) {
      return
    }
    expect(error._tag).toBe("ChildFailed")
    expect(error.name).toBe("boom")
    expect(error.status).toBe("Failed")
  })
})
