import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Logger from "../../packages/core/src/engine/Logger.ts"

describe("Logger", () => {
  test("a failing exporter does not stop other exporters", () => {
    Effect.runSync(Effect.gen(function*() {
      const logger = yield* Logger.make()
      const entries: Array<Logger.Entry> = []
      yield* logger.addExporter({
        export: () => {
          throw new Error("sink offline")
        }
      })
      yield* logger.addExporter({
        export: (entry) => {
          entries.push(entry)
        }
      })

      yield* logger.write({ name: "app", type: "info", level: Logger.rank.info, args: ["message"] })
      expect(entries.map((entry) => entry.args)).toEqual([["message"]])
    }))
  })

  test("keeps the newest records and drops debug at the default threshold", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const logger = yield* Logger.make()
      logger.bufferSize = 2
      yield* logger.write({ name: "root", type: "info", level: Logger.rank.info, args: ["one"] })
      yield* logger.write({ name: "root", type: "info", level: Logger.rank.info, args: ["two"] })
      yield* logger.write({ name: "root", type: "debug", level: Logger.rank.debug, args: ["hidden"] })
      yield* logger.write({ name: "root", type: "info", level: Logger.rank.info, args: ["three"] })
      expect(logger.buffer.map((entry) => entry.args[0])).toEqual(["two", "three"])
      expect(logger.buffer.map((entry) => entry.sn)).toEqual([2, 4])
    }))
  })

  test("a disposer removes only the exporter that registered it", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const logger = yield* Logger.make()
      logger.exporters.clear()
      const first: Array<string> = []
      const second: Array<string> = []
      const removeFirst = yield* logger.addExporter({
        export: (entry) => {
          first.push(String(entry.args[0]))
        }
      })
      yield* logger.addExporter({
        export: (entry) => {
          second.push(String(entry.args[0]))
        }
      })
      removeFirst()
      yield* logger.write({ name: "root", type: "info", level: Logger.rank.info, args: ["test"] })
      expect(first).toEqual([])
      expect(second).toEqual(["test"])
    }))
  })
})

test("only own exporter levels override the default for special names", () => {
  Effect.runSync(Effect.gen(function*() {
    const logger = yield* Logger.make()
    const names: Array<string> = []
    yield* logger.addExporter({
      levels: { default: Logger.rank.error, ["__proto__"]: Logger.rank.debug },
      export: (entry) => {
        names.push(entry.name)
      }
    })
    for (const name of ["app", "constructor", "toString", "__proto__"]) {
      yield* logger.write({ name, type: "debug", level: Logger.rank.debug, args: [] })
    }
    expect(names).toEqual(["__proto__"])
  }))
})

test("rejected exporter promises cannot escape a synchronous write", async () => {
  const logger = Effect.runSync(Logger.make())
  const release = Promise.withResolvers<void>()
  const seen: Array<number> = []
  Effect.runSync(logger.addExporter({
    async export() {
      await release.promise
      throw new Error("async exporter failed")
    }
  }))
  Effect.runSync(logger.addExporter({
    export: (entry) => {
      seen.push(entry.sn)
    }
  }))
  Effect.runSync(logger.write({ name: "root", type: "info", level: Logger.rank.info, args: [] }))
  expect(seen).toEqual([1])
  release.resolve()
  await Bun.sleep(10)
  expect(logger.buffer).toHaveLength(1)
})
