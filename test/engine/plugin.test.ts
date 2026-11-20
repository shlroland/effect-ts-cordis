import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { gen, InvalidPluginProbeYield, service } from "../../src/engine/plugin.ts"
import { run } from "../utils/run.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

const Database = service<Db>("database")
const Logger = service<Log>("logger")

describe("Plugin.gen", () => {
  test("collects branded services into requirements", () => {
    const plugin = gen(function*() {
      const db = yield* Database
      const log = yield* Logger
      log.info(db.query("select 1"))
      return "ok" as const
    })

    expect(plugin.requirements.map((s) => s.pluginKey)).toEqual(["database", "logger"])
  })

  test("dedupes the same service yielded twice", () => {
    const plugin = gen(function*() {
      yield* Database
      yield* Database
      return "ok" as const
    })

    expect(plugin.requirements.map((s) => s.pluginKey)).toEqual(["database"])
  })

  test("skips ordinary Effects during probe and still collects services", () => {
    const plugin = gen(function*() {
      yield* Effect.log("probe should skip this")
      const db = yield* Database
      yield* Effect.succeed(db.query("x"))
      return "ok" as const
    })

    expect(plugin.requirements.map((s) => s.pluginKey)).toEqual(["database"])
  })

  test("real effect runs with provided services", () => {
    const plugin = gen(function*() {
      yield* Effect.log("hello")
      const db = yield* Database
      return db.query("select 1")
    })

    const result = run(
      plugin.effect.pipe(
        Effect.provideService(Database, {
          query: (sql) => `ok:${sql}`
        })
      )
    )
    expect(result).toBe("ok:select 1")
  })

  test("skips nested Generators yielded without yield*", () => {
    const plugin = gen(function*() {
      // Probe sees a Generator object (not flattened). Cast: gen's Eff bound is Effect.
      yield (function*() {
        yield* Database
        return "inner"
      })() as never
      yield* Logger
      return "ok" as const
    })

    // Inner gen was not driven during probe — only Logger is collected.
    expect(plugin.requirements.map((s) => s.pluginKey)).toEqual(["logger"])
  })

  test("collects services from yield* nested Generators (flattened)", () => {
    const plugin = gen(function*() {
      yield* (function*() {
        yield* Database
        return "inner"
      })()
      return "ok" as const
    })

    expect(plugin.requirements.map((s) => s.pluginKey)).toEqual(["database"])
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
