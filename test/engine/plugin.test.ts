import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { effect, gen, Plugin, service } from "../../src/engine/plugin/internal/core.ts"
import {
  CircularDependency,
  DuplicateProvide,
  InvalidPluginProbeYield,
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
  test("returns a single-node PluginGraph", () => {
    const graph = gen(function*() {
      return "ok" as const
    })
    expect(graph.nodes).toHaveLength(1)
    expect(typeof graph.pipe).toBe("function")
  })

  test("collects branded services into requirements", () => {
    const node = onlyNode(gen(function*() {
      const db = yield* Database
      const log = yield* Logger
      log.info(db.query("select 1"))
      return "ok" as const
    }))

    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database", "logger"])
    expect(node.provides).toEqual([])
  })

  test("dedupes the same service yielded twice", () => {
    const node = onlyNode(gen(function*() {
      yield* Database
      yield* Database
      return "ok" as const
    }))

    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database"])
  })

  test("skips ordinary Effects during probe and still collects services", () => {
    const node = onlyNode(gen(function*() {
      yield* Effect.log("probe should skip this")
      const db = yield* Database
      yield* Effect.succeed(db.query("x"))
      return "ok" as const
    }))

    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database"])
  })

  test("real effect runs with provided services", () => {
    const node = onlyNode(gen(function*() {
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

  test("skips nested Generators yielded without yield*", () => {
    const node = onlyNode(gen(function*() {
      yield (function*() {
        yield* Database
        return "inner"
      })() as never
      yield* Logger
      return "ok" as const
    }))

    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["logger"])
  })

  test("collects services from yield* nested Generators (flattened)", () => {
    const node = onlyNode(gen(function*() {
      yield* (function*() {
        yield* Database
        return "inner"
      })()
      return "ok" as const
    }))

    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["database"])
  })

  test("throws InvalidPluginProbeYield for non-service, non-Effect, non-Generator yields", () => {
    expect(() =>
      gen(function*() {
        yield 42 as never
        return "ok" as const
      })
    ).toThrow(InvalidPluginProbeYield)
  })
})

describe("Plugin.effect", () => {
  test("declares provides and keeps foreign requirements", () => {
    const node = onlyNode(effect(Database, function*() {
      const log = yield* Logger
      log.info("boot")
      return {
        query: (sql: string) => `ok:${sql}`
      }
    }))

    expect(node.provides.map((s) => s.pluginKey)).toEqual(["database"])
    expect(node.requirements.map((s) => s.pluginKey)).toEqual(["logger"])
  })

  test("drops self-tag from requirements to avoid self-wait", () => {
    const node = onlyNode(effect(Database, function*() {
      yield* Database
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
  const DatabaseLive = effect(Database, function*() {
    return { query: (sql: string) => `ok:${sql}` } satisfies Db
  })
  const LoggerLive = effect(Logger, function*() {
    return { info: (_msg: string) => undefined } satisfies Log
  })
  const Bot = service<{ ready: true }>("bot")
  const BotLive = effect(Bot, function*() {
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
    // Logger provided last → appears first among deps, then Database, then Bot
    expect(graph.nodes.map((n) => n.provides[0]?.pluginKey)).toEqual([
      "logger",
      "database",
      "bot"
    ])
    // Nodes remain separate (Bot still has its own requirements on its node)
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
    const DatabaseLive2 = effect(Database, function*() {
      return { query: (sql: string) => sql } satisfies Db
    })
    expect(() => Plugin.mergeAll(DatabaseLive, DatabaseLive2)).toThrow(DuplicateProvide)
    expect(() => BotLive.pipe(Plugin.provide(DatabaseLive), Plugin.provide(DatabaseLive2))).toThrow(
      DuplicateProvide
    )
  })

  test("different tags with the same pluginKey still conflict (strict)", () => {
    const DatabaseB = service<Db>("database")
    const DatabaseLiveB = effect(DatabaseB, function*() {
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
    const PingLive = effect(Ping, function*() {
      yield* Pong
      return { ping: true as const }
    })
    const PongLive = effect(Pong, function*() {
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
