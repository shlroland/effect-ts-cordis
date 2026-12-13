/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/logger.spec.ts
 * Compat C2b — buffer, exporter disposal, and caller / intercept names.
 */
import { describe, expect, test } from "bun:test"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import { type CompatContext, createRoot, destroyRoot } from "./harness.ts"

interface Captured {
  readonly name: string
  readonly args: ReadonlyArray<unknown>
}

const setup = async () => {
  const ctx = await createRoot()
  const captured: Array<Captured> = []
  ctx.logger.exporter({
    colors: 0,
    levels: { default: 3 },
    export: (message) => {
      captured.push(message)
    }
  })
  return { ctx, captured }
}

describe("Logger", () => {
  test("keeps the bounded buffer in place and chronological", async () => {
    const ctx = await createRoot()
    try {
      const buffer = ctx.logger.buffer
      ctx.logger.bufferSize = 2
      ctx.logger.info("one")
      ctx.logger.info("two")
      ctx.logger.info("three")
      expect(ctx.logger.buffer).toBe(buffer)
      expect(buffer.map((message) => message.args[0])).toEqual(["two", "three"])

      ctx.logger.bufferSize = 1
      ctx.logger.info("four")
      expect(buffer.map((message) => message.args[0])).toEqual(["four"])

      ctx.logger.bufferSize = 0
      ctx.logger.info("five")
      expect(buffer).toEqual([])
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("disposes the exporter that registered the disposer", async () => {
    const ctx = await createRoot()
    try {
      ctx.logger.exporters.clear()
      const first: Array<Captured> = []
      const second: Array<Captured> = []
      const disposeFirst = ctx.logger.exporter({
        export: (message) => {
          first.push(message)
        }
      })
      const disposeSecond = ctx.logger.exporter({
        export: (message) => {
          second.push(message)
        }
      })

      disposeFirst()
      ctx.logger.info("test")
      expect(first).toEqual([])
      expect(second).toHaveLength(1)

      disposeSecond()
      ctx.logger.info("test")
      expect(second).toHaveLength(1)
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("uses fiber name when called from outside any service", async () => {
    const { ctx, captured } = await setup()
    try {
      ctx.logger.debug("hello")
      expect(captured.map((message) => message.name)).toEqual(["root"])
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("honours explicit name argument", async () => {
    const { ctx, captured } = await setup()
    try {
      ctx.logger("custom").debug("hello")
      expect(captured.map((message) => message.name)).toEqual(["custom"])
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("honours intercept name", async () => {
    const { ctx, captured } = await setup()
    try {
      ctx.intercept("logger", { name: "intercepted" }).logger.debug("hello")
      expect(captured.map((message) => message.name)).toEqual(["intercepted"])
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("uses service name when called from inside a Service method (regression)", async () => {
    const { ctx, captured } = await setup()
    try {
      class FooService extends Service {
        static override name = "foo:driver"
        constructor(context: CompatContext) {
          super(context, "foo")
        }
        action() {
          this.ctx.logger.debug("from action")
        }
      }

      await ctx.use(FooService)
      ;(ctx as CompatContext & { foo: { action: () => void } }).foo.action()
      expect(captured.map((message) => message.name)).toContain("foo:driver")
      expect(captured.map((message) => message.name)).not.toContain("root")
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("still lets outer caller intercept override the service-derived name", async () => {
    const { ctx, captured } = await setup()
    try {
      class FooService extends Service {
        static override name = "foo:driver"
        constructor(context: CompatContext) {
          super(context, "foo")
        }
        action() {
          this.ctx.logger.debug("from action")
        }
      }

      await ctx.use(FooService)
      ;(ctx.intercept("logger", { name: "caller-override" }) as CompatContext & {
        foo: { action: () => void }
      }).foo.action()
      expect(captured.map((message) => message.name)).toContain("caller-override")
      expect(captured.map((message) => message.name)).not.toContain("foo:driver")
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("uses the innermost service name and restores the outer service", async () => {
    const { ctx, captured } = await setup()
    try {
      class BarService extends Service {
        static override name = "bar:driver"
        constructor(context: CompatContext) {
          super(context, "bar")
        }
        action() {
          this.ctx.logger.debug("from bar")
        }
      }

      class FooService extends Service {
        static override name = "foo:driver"
        static inject = ["bar"]
        constructor(context: CompatContext) {
          super(context, "foo")
        }
        action() {
          ;(this.ctx as CompatContext & { bar: { action: () => void } }).bar.action()
          this.ctx.logger.debug("from foo")
        }
      }

      await ctx.use(BarService)
      await ctx.use(FooService)
      await ctx.inject(["foo"], (context) => (context as CompatContext & { foo: { action: () => void } }).foo.action())

      expect(captured.map((message) => [message.name, message.args[0]])).toEqual([
        ["bar:driver", "from bar"],
        ["foo:driver", "from foo"]
      ])
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("uses service name when called from inside [Service.init] (unchanged behaviour)", async () => {
    const { ctx, captured } = await setup()
    try {
      class FooService extends Service {
        static override name = "foo:driver"
        constructor(context: CompatContext) {
          super(context, "foo")
        }
        async [Service.init]() {
          this.ctx.logger.debug("from init")
        }
      }

      await ctx.use(FooService)
      expect(captured.map((message) => message.name)).toContain("foo:driver")
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("logs an error whose errors array is empty", async () => {
    const { ctx, captured } = await setup()
    try {
      const error = new Error("empty aggregate")
      ;(error as Error & { errors: Array<Error> }).errors = []
      ctx.logger.warn(error)
      expect(captured).toHaveLength(1)
      expect(captured[0]?.args[0]).toBe(error)
    } finally {
      await destroyRoot(ctx)
    }
  })

  test("flattens an aggregate error into its members", async () => {
    const { ctx, captured } = await setup()
    try {
      const inner = new Error("inner")
      const outer = new Error("outer")
      ;(outer as Error & { errors: Array<Error> }).errors = [inner]
      ctx.logger.warn(outer)
      expect(captured).toHaveLength(1)
      expect(captured[0]?.args[0]).toBe(inner)
    } finally {
      await destroyRoot(ctx)
    }
  })
})

test("logging stops at circular causes and aggregate members but keeps sibling entries", async () => {
  const { ctx, captured } = await setup()
  try {
    const cycle = new Error("cycle")
    cycle.cause = cycle
    ctx.logger.error(cycle)
    const inner = new Error("inner")
    const outer = new Error("outer", { cause: inner })
    const aggregate = new AggregateError([outer])
    aggregate.errors.push(aggregate, inner)
    ctx.logger.error(aggregate)
    expect(captured.map(({ args }) => (args[0] as Error).message)).toEqual(["cycle", "inner", "outer", "inner"])
  } finally {
    await destroyRoot(ctx)
  }
})
