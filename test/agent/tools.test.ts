import { ToolError, type ToolEvents, Tools } from "@etsc/agent-runtime"
import { makeTool } from "@etsc/agent-runtime/tools"
import { boot } from "@etsc/app-boot"
import { Events, Instance } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { join } from "node:path"
import { makeTools, startTool } from "../../packages/agent-runtime/src/Tools.ts"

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
    const trim = makeTool({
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
      beforeRun: (text) => text === "blocked" ? Effect.fail(new ToolError({ message: "Tool denied" })) : Effect.void,
      run: (text) => {
        seen.push(text)
        return Effect.succeed(text.toUpperCase())
      }
    })
    yield* tools.register(trim)
    expect((yield* Effect.flip(tools.execute("trim", 42))).message).toContain("expected string")
    expect((yield* Effect.flip(tools.execute("trim", "  blocked  "))).message).toBe("Tool denied")
    expect(yield* tools.execute("trim", "  hello ")).toBe("HELLO")
    expect(seen).toEqual(["hello"])
    const listed = yield* tools.list
    expect(listed.find(({ name }) => name === "uppercase")?.inputSchema.required).toEqual(["text"])
    expect(listed.find(({ name }) => name === "trim")?.inputSchema).toEqual({ type: "string" })
  })))
})

test("scoped tool resolution shares native registrations and drops replaced entries", async () => {
  const parent = {}
  const child = {}
  const events = Effect.runSync(Events.make<ToolEvents>())
  const registry = makeTools({
    events,
    adapt: (tool) => tool,
    execute: (tool, input, execution) =>
      tool.prepare(input).pipe(
        Effect.flatMap(({ input, run }) => startTool(execution, input).pipe(Effect.andThen(run)))
      ),
    scopeChainOf: (scope) => scope === undefined ? [] : scope === child ? [child, parent] : [scope]
  })
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    yield* registry.service.register({
      name: "echo",
      description: "Global",
      inputSchema: Schema.toStandardSchemaV1(Schema.String),
      run: Effect.succeed
    })
    expect(registry.view(child).visible.get("echo")?.description).toBe("Global")
    const unrestrict = registry.restrict(parent, { deny: ["echo"] })
    expect(registry.view(child).knownNames.has("echo")).toBe(true)
    expect(registry.view(child).visible.has("echo")).toBe(false)
    expect(yield* registry.service.execute("echo", "global input")).toBe("global input")

    const scopedTool = {
      name: "echo",
      description: "Scoped",
      inputSchema: {},
      parallelSafe: false,
      prepare: () => Effect.succeed({ input: "scoped", run: Effect.succeed("scoped") })
    }
    const removeScoped = registry.insert(scopedTool, child)
    registry.insert({ ...scopedTool, name: "conditional" }, child)
    const signal = new AbortController().signal
    const resolved = yield* Effect.promise(() =>
      registry.resolve(child, signal, ({ name }) => name === "conditional" ? Promise.resolve(false) : undefined)
    )
    expect([...resolved.view(child).keys()]).toEqual(["echo"])
    expect(resolved.view(child).get("echo")?.description).toBe("Scoped")
    expect(resolved.view(parent).size).toBe(0)

    removeScoped()
    unrestrict()
    expect(registry.view(child).visible.get("echo")?.description).toBe("Global")
    expect(resolved.view(child).size).toBe(0)
  })))
})
