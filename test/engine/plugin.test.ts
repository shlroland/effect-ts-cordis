import { describe, expect, test } from "bun:test"
import { Context, Effect } from "effect"
import { effect, gen, Plugin, service } from "../../src/engine/plugin/internal/core.ts"
import {
  CircularDependency,
  DuplicateProvide,
  InvalidRequirement,
  type PluginGraph,
  type PluginNode
} from "../../src/engine/plugin/internal/kit.ts"
import { run } from "../utils/run.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

const Database = service<Db>("database")
const Logger = service<Log>("logger")

const onlyNode = <A, E, R>(graph: PluginGraph<A, E, R>): PluginNode<A, E, R> => {
  expect(graph.nodes).toHaveLength(1)
  return graph.nodes[0]!
}

describe("Plugin.gen", () => {
  test("returns a single-node PluginGraph with explicit requires", () => {
    const graph = gen([], function*() {
      return "ok" as const
    })
    expect(graph.nodes).toHaveLength(1)
    expect(typeof graph.pipe).toBe("function")
    expect(onlyNode(graph).requirements).toEqual([])
  })

  test("records explicit requires (not inferred from yields)", () => {
    const node = onlyNode(gen([Database, Logger], function*() {
      // Body can use Effect freely; listing drives hot-load waits.
      yield* Effect.log("boot")
      const db = yield* Database
      const log = yield* Logger
      log.info(db.query("select 1"))
      return "ok" as const
    }))

    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database", "logger"])
    expect(node.provides).toEqual([])
  })

  test("dedupes the same tag listed twice in requires", () => {
    const node = onlyNode(gen([Database, Database], function*() {
      return "ok" as const
    }))
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database"])
  })

  test("cover allows unused requires entries", () => {
    const node = onlyNode(gen([Database, Logger], function*() {
      yield* Database
      return "ok" as const
    }))
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database", "logger"])
  })

  test("real effect runs with provided services", () => {
    const node = onlyNode(gen([Database], function*() {
      yield* Effect.log("hello")
      const db = yield* Database
      return db.query("select 1")
    }))

    const result = run(
      node.effect.pipe(
        Effect.provideService(Database, {
          query: (sql: string) => `ok:${sql}`
        })
      ) as Effect.Effect<string>
    )
    expect(result).toBe("ok:select 1")
  })

  test("rejects non-Plugin.service requires entries", () => {
    const bare = Context.Service<Db>("database")
    expect(() =>
      gen([bare as never], function*() {
        return "ok" as const
      })
    ).toThrow(InvalidRequirement)
  })
})

describe("Plugin.effect", () => {
  test("declares provides and explicit requires", () => {
    const node = onlyNode(effect(Database, [Logger], function*() {
      const log = yield* Logger
      log.info("boot")
      return {
        query: (sql: string) => `ok:${sql}`
      }
    }))

    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["logger"])
  })

  test("drops self-tag from requires to avoid self-wait", () => {
    const node = onlyNode(effect(Database, [Database], function*() {
      return {
        query: (sql: string) => sql
      }
    }))

    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.requirements).toEqual([])
  })

  test("Plugin namespace exposes effect", () => {
    const node = onlyNode(Plugin.effect(Database, [], function*() {
      return { query: (sql: string) => sql }
    }))
    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.provides[0]).toBe(Database)
  })
})

describe("Plugin.merge / provide", () => {
  const DatabaseLive = effect(Database, [], function*() {
    return { query: (sql: string) => `ok:${sql}` } satisfies Db
  })
  const LoggerLive = effect(Logger, [], function*() {
    return { info: (_msg: string) => undefined } satisfies Log
  })
  const Bot = service<{ ready: true }>("bot")
  const BotLive = effect(Bot, [Database, Logger], function*() {
    yield* Database
    yield* Logger
    return { ready: true as const }
  })

  test("mergeAll concatenates nodes without fusing", () => {
    const graph = Plugin.mergeAll(DatabaseLive, LoggerLive, BotLive)
    expect(graph.nodes).toHaveLength(3)
    expect(graph.nodes.map((n) => n.provides.map((s) => s.pluginKey))).toEqual([
      ["database"],
      ["logger"],
      ["bot"]
    ])
  })

  test("merge data-first matches pipe(Plugin.merge)", () => {
    const viaPipe = DatabaseLive.pipe(Plugin.merge(LoggerLive))
    const viaCall = Plugin.merge(DatabaseLive, LoggerLive)
    expect(viaPipe.nodes).toHaveLength(2)
    expect(viaCall.nodes).toHaveLength(2)
    expect(viaPipe.nodes.map((n) => n.provides[0]?.pluginKey)).toEqual(
      viaCall.nodes.map((n) => n.provides[0]?.pluginKey)
    )
  })

  test("provide puts dependency nodes before self", () => {
    const graph = BotLive.pipe(
      Plugin.provide(DatabaseLive),
      Plugin.provide(LoggerLive)
    )
    expect(graph.nodes).toHaveLength(3)
    expect(graph.nodes.map((n) => n.provides[0]?.pluginKey)).toEqual([
      "logger",
      "database",
      "bot"
    ])
    expect(graph.nodes[2]!.requirements.map((s) => s.pluginKey)).toEqual([
      "database",
      "logger"
    ])
  })

  test("provide data-first matches pipe", () => {
    const viaPipe = BotLive.pipe(Plugin.provide(DatabaseLive))
    const viaCall = Plugin.provide(BotLive, DatabaseLive)
    expect(viaPipe.nodes.map((n) => n.provides[0]?.pluginKey)).toEqual(
      viaCall.nodes.map((n) => n.provides[0]?.pluginKey)
    )
  })

  test("mergeAll skips the same node reference", () => {
    const graph = Plugin.mergeAll(DatabaseLive, DatabaseLive, LoggerLive)
    expect(graph.nodes).toHaveLength(2)
    expect(graph.nodes.map((n) => n.provides[0]?.pluginKey)).toEqual(["database", "logger"])
  })

  test("provide skips the same dependency node if provided twice", () => {
    const graph = BotLive.pipe(
      Plugin.provide(DatabaseLive),
      Plugin.provide(DatabaseLive)
    )
    expect(graph.nodes).toHaveLength(2)
    expect(graph.nodes.map((n) => n.provides[0]?.pluginKey)).toEqual(["database", "bot"])
  })

  test("duplicate provide of the same PluginService tag across nodes throws", () => {
    const DatabaseLive2 = effect(Database, [], function*() {
      return { query: (sql: string) => sql } satisfies Db
    })
    expect(() => Plugin.mergeAll(DatabaseLive, DatabaseLive2)).toThrow(DuplicateProvide)
    expect(() => BotLive.pipe(Plugin.provide(DatabaseLive), Plugin.provide(DatabaseLive2))).toThrow(
      DuplicateProvide
    )
  })

  test("different tags with the same pluginKey still conflict (strict)", () => {
    const DatabaseB = service<Db>("database")
    const DatabaseLiveB = effect(DatabaseB, [], function*() {
      return { query: (sql: string) => sql } satisfies Db
    })
    expect(Database).not.toBe(DatabaseB)
    expect(Database.pluginKey).toBe(DatabaseB.pluginKey)
    expect(() => Plugin.mergeAll(DatabaseLive, DatabaseLiveB)).toThrow(DuplicateProvide)
  })

  test("acyclic provide graph is accepted", () => {
    expect(() =>
      BotLive.pipe(
        Plugin.provide(DatabaseLive),
        Plugin.provide(LoggerLive)
      )
    ).not.toThrow()
  })

  test("circular requirements throw CircularDependency", () => {
    const Ping = service<{ ping: true }>("ping")
    const Pong = service<{ pong: true }>("pong")
    const PingLive = effect(Ping, [Pong], function*() {
      yield* Pong
      return { ping: true as const }
    })
    const PongLive = effect(Pong, [Ping], function*() {
      yield* Ping
      return { pong: true as const }
    })

    expect(() => Plugin.mergeAll(PingLive, PongLive)).toThrow(CircularDependency)
    try {
      Plugin.mergeAll(PingLive, PongLive)
    } catch (error) {
      expect(error).toBeInstanceOf(CircularDependency)
      expect((error as CircularDependency).path.length).toBeGreaterThanOrEqual(3)
      expect((error as CircularDependency).path[0]).toBe(
        (error as CircularDependency).path.at(-1)
      )
    }
  })
})
