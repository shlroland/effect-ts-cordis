import { Tools } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Instance } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { join } from "node:path"

test("a tool is discoverable and callable for the lifetime of its provider plugin", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const tools = yield* launched.registry.get(Tools)
    const [definition] = yield* tools.list
    expect(definition?.name).toBe("uppercase")
    if (!definition) throw new Error("missing uppercase tool")
    const duplicate = yield* Effect.scoped(Effect.flip(tools.register({
      ...definition,
      inputSchema: Schema.toStandardSchemaV1(Schema.String),
      run: Effect.succeed
    })))
    expect(duplicate.message).toBe("Tool already registered: uppercase")
    expect(yield* tools.execute("uppercase", { text: "hello" })).toBe("HELLO")
    expect((yield* Effect.flip(tools.execute("uppercase", { text: 42 })))._tag).toBe("ToolError")

    const provider = (yield* launched.root.children).find((child) => child.name === "uppercase")
    if (!provider) throw new Error("missing uppercase plugin")
    yield* Instance.dispose(provider)
    expect(yield* tools.list).toEqual([])
    expect((yield* Effect.flip(tools.execute("uppercase", {}))).message).toBe("Unknown tool: uppercase")
  })))
})

test("tool handlers receive only validated inputs, including transformed async results", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const tools = yield* launched.registry.get(Tools)
    const seen: Array<unknown> = []
    const invalid = yield* Effect.flip(tools.register({
      name: "raw",
      description: "Unsupported raw schema",
      // @ts-expect-error A raw JSON Schema provides no Standard Schema validator.
      inputSchema: { type: "string" },
      run: () => Effect.succeed(null)
    }))
    expect(invalid.message).toContain("Standard Schema V1")
    yield* tools.register({
      name: "trim",
      description: "Trim a string",
      jsonSchema: { type: "string" },
      inputSchema: {
        "~standard": {
          version: 1,
          vendor: "test",
          validate: async (value) =>
            typeof value === "string" ? { value: value.trim() } : { issues: [{ message: "expected string" }] }
        }
      },
      run: (text) => {
        seen.push(text)
        return Effect.succeed(text.toUpperCase())
      }
    })
    expect((yield* Effect.flip(tools.execute("trim", 42))).message).toContain("expected string")
    expect(yield* tools.execute("trim", "  hello ")).toBe("HELLO")
    expect(seen).toEqual(["hello"])
    const listed = yield* tools.list
    expect(listed.find(({ name }) => name === "uppercase")?.inputSchema.required).toEqual(["text"])
    expect(listed.find(({ name }) => name === "trim")?.inputSchema).toEqual({ type: "string" })
  })))
})
