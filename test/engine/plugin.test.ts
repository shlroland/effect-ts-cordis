import { describe, expect, test } from "bun:test"
import { Context, Effect } from "effect"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import { run } from "../utils/run.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

const Database = Plugin.service("database")<Db>()
const Logger = Plugin.service("logger")<Log>()

const onlyNode = <P, E, R>(graph: Plugin.PluginGraph<P, E, R>): Plugin.PluginNode<any, any, any> => {
  expect(graph.nodes).toHaveLength(1)
  return graph.nodes[0]!
}

describe("Plugin.gen", () => {
  test("deferred form returns empty requirements", () => {
    const graph = Plugin.gen(function*() {
      return "ok" as const
    })
    expect(graph.nodes).toHaveLength(1)
    expect(typeof graph.pipe).toBe("function")
    expect(onlyNode(graph).requirements).toEqual([])
  })

  test("immediate form records requires with cover", () => {
    const node = onlyNode(Plugin.gen([Database, Logger], function*() {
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
    const node = onlyNode(Plugin.gen([Database, Database], function*() {
      return "ok" as const
    }))
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database"])
  })

  test("cover allows unused requires entries", () => {
    const node = onlyNode(Plugin.gen([Database, Logger], function*() {
      yield* Database
      return "ok" as const
    }))
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database", "logger"])
  })

  test("pipes named dependencies into a plugin and reads the provided service", () => {
    const graph = Plugin.dependencies({ Database }).pipe((inject) =>
      Plugin.gen(inject, function*($) {
        yield* Effect.log("hello")
        const db = yield* $.Database
        return db.query("select 1")
      })
    )
    const node = onlyNode(graph)

    expect(node.requirements).toEqual([Database])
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
      Plugin.gen([bare as never], function*() {
        return "ok" as const
      })
    ).toThrow(Plugin.InvalidRequirement)
  })
})

describe("Plugin.requires", () => {
  test("pipe merges tags into a deferred gen node", () => {
    const node = onlyNode(
      Plugin.gen(function*() {
        yield* Database
        yield* Logger
        return "ok" as const
      }).pipe(
        Plugin.requires(Database),
        Plugin.requires(Logger)
      )
    )
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database", "logger"])
  })

  test("accepts a tag array and data-first dual", () => {
    const base = Plugin.gen(function*() {
      yield* Database
      return "ok" as const
    })
    const viaPipe = base.pipe(Plugin.requires([Database, Logger]))
    const viaCall = Plugin.requires(base, [Database, Logger])
    expect(onlyNode(viaPipe).requirements.map((s) => s.pluginKey)).toEqual(["database", "logger"])
    expect(onlyNode(viaCall).requirements.map((s) => s.pluginKey)).toEqual(["database", "logger"])
  })

  test("drops provided self-tag when merging", () => {
    const node = onlyNode(
      Plugin.effect(Database, function*() {
        return { query: (sql: string) => sql }
      }).pipe(Plugin.requires(Database), Plugin.requires(Logger))
    )
    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["logger"])
  })

  test("rejects multi-node graphs", () => {
    const a = Plugin.effect(Database, function*() {
      return { query: (sql: string) => sql }
    })
    const b = Plugin.effect(Logger, function*() {
      return { info: (_msg: string) => undefined }
    })
    expect(() => Plugin.mergeAll(a, b).pipe(Plugin.requires(Database))).toThrow(Plugin.InvalidRequirement)
  })
})

describe("Plugin.effect", () => {
  test("deferred effect + requires pipe", () => {
    const node = onlyNode(
      Plugin.effect(Database, function*() {
        const log = yield* Logger
        log.info("boot")
        return {
          query: (sql: string) => `ok:${sql}`
        }
      }).pipe(Plugin.requires(Logger))
    )

    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["logger"])
  })

  test("immediate form declares provides and requires", () => {
    const node = onlyNode(Plugin.effect(Database, [Logger], function*() {
      const log = yield* Logger
      log.info("boot")
      return {
        query: (sql: string) => `ok:${sql}`
      }
    }))

    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["logger"])
  })

  test("drops self-tag from immediate requires", () => {
    const node = onlyNode(Plugin.effect(Database, [Database], function*() {
      return {
        query: (sql: string) => sql
      }
    }))

    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.requirements).toEqual([])
  })

  test("Plugin namespace exposes effect", () => {
    const node = onlyNode(Plugin.effect(Database, function*() {
      return { query: (sql: string) => sql }
    }))
    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.provides[0]).toBe(Database)
  })
})

describe("Plugin.merge / provide", () => {
  const DatabaseLive = Plugin.effect(Database, function*() {
    return { query: (sql: string) => `ok:${sql}` } satisfies Db
  })
  const LoggerLive = Plugin.effect(Logger, function*() {
    return { info: (_msg: string) => undefined } satisfies Log
  })
  const Bot = Plugin.service("bot")<{ ready: true }>()
  const BotLive = Plugin.effect(Bot, function*() {
    yield* Database
    yield* Logger
    return { ready: true as const }
  }).pipe(Plugin.requires([Database, Logger]))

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
    const DatabaseLive2 = Plugin.effect(Database, function*() {
      return { query: (sql: string) => sql } satisfies Db
    })
    expect(() => Plugin.mergeAll(DatabaseLive, DatabaseLive2)).toThrow(Plugin.DuplicateProvide)
    expect(() => BotLive.pipe(Plugin.provide(DatabaseLive), Plugin.provide(DatabaseLive2))).toThrow(
      Plugin.DuplicateProvide
    )
  })

  test("different tags with the same pluginKey still conflict (strict)", () => {
    const DatabaseB = Plugin.service("database")<Db>()
    const DatabaseLiveB = Plugin.effect(DatabaseB, function*() {
      return { query: (sql: string) => sql } satisfies Db
    })
    expect(Database).not.toBe(DatabaseB)
    expect(Database.pluginKey).toBe(DatabaseB.pluginKey)
    expect(() => Plugin.mergeAll(DatabaseLive, DatabaseLiveB)).toThrow(Plugin.DuplicateProvide)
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
    const Ping = Plugin.service("ping")<{ ping: true }>()
    const Pong = Plugin.service("pong")<{ pong: true }>()
    const PingLive = Plugin.effect(Ping, function*() {
      yield* Pong
      return { ping: true as const }
    }).pipe(Plugin.requires(Pong))
    const PongLive = Plugin.effect(Pong, function*() {
      yield* Ping
      return { pong: true as const }
    }).pipe(Plugin.requires(Ping))

    expect(() => Plugin.mergeAll(PingLive, PongLive)).toThrow(Plugin.CircularDependency)
    try {
      Plugin.mergeAll(PingLive, PongLive)
    } catch (error) {
      expect(error).toBeInstanceOf(Plugin.CircularDependency)
      expect((error as Plugin.CircularDependency).path.length).toBeGreaterThanOrEqual(3)
      expect((error as Plugin.CircularDependency).path[0]).toBe(
        (error as Plugin.CircularDependency).path.at(-1)
      )
    }
  })
})
