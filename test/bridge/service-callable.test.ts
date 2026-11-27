/**
 * S6.P1 — callable Service: `[Service.invoke]` → ctx.logger(...).
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { Service, symbols } from "../../packages/core/src/bridge/Service.ts"

class Logger extends Service {
  static override readonly provide = "logger"

  readonly lines: Array<string> = [];

  // Use Service.invoke (not a local alias) so TS keeps distinct symbol keys vs [extend].
  [Service.invoke](msg: string) {
    this.lines.push(msg)
    return `log:${msg}`
  }

  info(msg: string) {
    return (this as any)[Service.invoke](`info ${msg}`)
  }
}

class Plain extends Service {
  static override readonly provide = "plain"
  hello() {
    return "hi"
  }
}

describe("bridge Service callable (S6.P1)", () => {
  test("ctx.logger(...) routes to [Service.invoke]", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const logger = new Logger(ctx)

      expect(typeof logger).toBe("function")
      expect(typeof (ctx as any).logger).toBe("function")
      expect((ctx as any).logger[symbols.original]).toBe(logger)

      expect((logger as any)("hello")).toBe("log:hello")
      expect((ctx as any).logger("world")).toBe("log:world")
      expect(logger.lines).toEqual(["hello", "world"])
    })))
  })

  test("callable still exposes methods and instanceof", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const logger = new Logger(ctx)

      expect(logger).toBeInstanceOf(Logger)
      expect(logger).toBeInstanceOf(Service)
      expect(logger.info("x")).toBe("log:info x")
      expect((ctx as any).logger.info("y")).toBe("log:info y")
      expect(logger.lines).toEqual(["info x", "info y"])
    })))
  })

  test("service without invoke stays a plain object", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const plain = new Plain(ctx)

      expect(typeof plain).toBe("object")
      expect(plain.hello()).toBe("hi")
      expect((ctx as any).plain.hello()).toBe("hi")
      expect(() => (plain as any)()).toThrow()
    })))
  })

  test("extend keeps callable and does not re-provide", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const logger = new Logger(ctx)
      const child = (logger as any)[symbols.extend]({ tag: "child" })

      expect(typeof child).toBe("function")
      expect(child("z")).toBe("log:z")
      expect(child.tag).toBe("child")
      expect((ctx as any).logger[symbols.original]).toBe(logger)
      expect((ctx as any).logger).not.toBe(child)
    })))
  })
})
