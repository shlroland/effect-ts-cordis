import { Cordis } from "@etsc/core"
import { expect, test } from "bun:test"
import { withRoot } from "../compat/cordis/harness.ts"

test("once keeps filtered events pending and releases its registration before reentrant calls", () =>
  withRoot(async (root) => {
    let calls = 0
    const stop = root.once("ping", () => {
      calls++
      root.emit("ping")
    })
    root.emit({ [Cordis.Context.filter]: () => false }, "ping")
    expect(calls).toBe(0)
    root.emit("ping")
    expect(calls).toBe(1)
    expect(root.fiber.leak(stop)).toBe(false)
  }))

test("an exporter method receives its original instance", () =>
  withRoot(async (root) => {
    class Sink {
      count = 0
      export() {
        this.count++
      }
    }
    const sink = new Sink()
    const stop = root.logger.exporter(sink)
    root.logger.info("one")
    await stop()
    root.logger.info("two")
    expect(sink.count).toBe(1)
  }))

test("dispatch reports public event modes, receivers and arguments without recursive notifications", () =>
  withRoot(async (root) => {
    const seen: Array<ReadonlyArray<unknown>> = []
    const receiver = {}
    const name = Symbol("ping")
    const end = () => "end"
    root.on("internal/dispatch", (...args: Array<unknown>) => {
      seen.push(args)
    })
    root.emit(receiver, "ping", 1)
    root.emit("internal/hidden")
    await root.parallel(name)
    await root.serial("ping", 2)
    root.bail("ping", 3)
    root.waterfall("ping", 4, end)
    root.events.dispatch("custom", [receiver, name, 5])
    expect(seen).toEqual([
      ["emit", "ping", [1], receiver],
      ["parallel", name, [], null],
      ["serial", "ping", [2], null],
      ["bail", "ping", [3], null],
      ["waterfall", "ping", [4, end], null],
      ["custom", name, [5], receiver]
    ])
  }))

test("a removed waterfall callback still forwards its continuation", () =>
  withRoot(async (root) => {
    const stop = root.on("step", (value: number, next: () => number) => value + next())
    const [callback] = root.events.dispatch("waterfall", ["step", 1])
    expect(callback!(2, () => 5)).toBe(7)
    stop()
    expect(callback!(2, () => 5)).toBe(5)
  }))
