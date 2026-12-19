import { ToolError, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { App, Instance, Plugin } from "@etsc/core"
import { mcpToolsPlugin } from "@etsc/mcp-tools"
import { webToolsPlugin } from "@etsc/web-tools"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"

test("MCP discovers paged tools, validates before calling, maps failures and closes on disposal", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const [client, transport] = InMemoryTransport.createLinkedPair()
    const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } })
    let closed = false
    server.onclose = () => {
      closed = true
    }
    let calls = 0
    const inputSchema = { type: "object" as const, properties: { n: { type: "integer" } }, required: ["n"] }
    server.setRequestHandler(ListToolsRequestSchema, ({ params }) =>
      params?.cursor === "next"
        ? { tools: [{ name: "echo", inputSchema }] }
        : { tools: [{ name: "hidden", inputSchema }], nextCursor: "next" })
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      calls++
      return { isError: params.arguments?.n === 0, content: [{ type: "text", text: String(params.arguments?.n) }] }
    })
    yield* Effect.promise(() => server.connect(transport))
    const app = yield* App.launch(
      mcpToolsPlugin({ server: "demo", transport: () => client, allow: ["echo"] }).pipe(Plugin.provide(toolsPlugin()))
    )
    const tools = yield* app.registry.get(Tools)
    const name = "mcp__demo__echo"
    expect(yield* tools.list).toEqual([{ name, description: "echo", inputSchema }])
    expect((yield* Effect.flip(tools.execute(name, { n: "wrong" }))).message).toContain("Invalid input")
    expect(calls).toBe(0)
    expect(yield* tools.execute(name, { n: 2 })).toEqual({
      content: [{ type: "text", text: "2" }],
      structuredContent: null
    })
    expect((yield* Effect.flip(tools.execute(name, { n: 0 }))).message).toContain("reported an error")
    yield* tools.registerPolicy({
      visible: () => true,
      authorize: ({ targets }) => {
        expect(targets).toEqual([{ action: "mcp", resource: "demo/echo" }])
        return Effect.fail(new ToolError({ message: "Denied" }))
      }
    })
    expect((yield* Effect.flip(tools.execute(name, { n: 3 }))).message).toBe("Denied")
    expect(calls).toBe(2)
    yield* Instance.dispose(app.root)
    expect(yield* tools.list).toEqual([])
    expect(closed).toBe(true)
  }))))

test("web tools restrict origins, cap UTF-8 and search results, and cancel pending requests", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    let calls = 0
    const started = yield* Deferred.make<void>()
    let aborted = false
    const item = { title: "Example", url: "https://example.org/", snippet: "text" }
    const app = yield* App.launch(
      webToolsPlugin({
        origins: ["https://example.org"],
        maxBytes: 4,
        request: async (url, init) => {
          calls++
          expect(init.redirect).toBe("error")
          expect(init.credentials).toBe("omit")
          if (url.endsWith("/wait")) {
            Deferred.doneUnsafe(started, Effect.void)
            return new Promise<Response>((_, reject) =>
              init.signal?.addEventListener("abort", () => {
                aborted = true
                reject(new Error("aborted"))
              })
            )
          }
          if (url.endsWith("/binary")) return new Response(new Uint8Array([1]))
          return new Response("你好", { headers: { "content-type": "text/plain" } })
        },
        search: async () => [item, item]
      }).pipe(Plugin.provide(toolsPlugin()))
    )
    const tools = yield* app.registry.get(Tools)
    for (const url of ["http://example.org", "https://example.org.evil", "https://user@example.org", "file:///a"]) {
      expect((yield* Effect.flip(tools.execute("web_fetch", { url }))).message).toContain("Invalid input")
    }
    expect(calls).toBe(0)
    expect(yield* tools.execute("web_fetch", { url: item.url })).toEqual({
      url: item.url,
      text: "你",
      type: "text/plain",
      truncated: true
    })
    yield* Effect.flip(tools.execute("web_fetch", { url: item.url + "binary" }))
    expect(yield* tools.execute("web_search", { query: "demo", limit: 1 })).toEqual([item])
    const fiber = yield* tools.execute("web_fetch", { url: item.url + "wait" }).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    yield* Fiber.interrupt(fiber)
    expect(aborted).toBe(true)
    yield* tools.registerPolicy({
      visible: () => true,
      authorize: ({ targets }) => Effect.fail(new ToolError({ message: JSON.stringify(targets) }))
    })
    expect((yield* Effect.flip(tools.execute("web_fetch", { url: "https://EXAMPLE.org" }))).message)
      .toBe(JSON.stringify([{ action: "web_fetch", resource: item.url }]))
    expect((yield* Effect.flip(tools.execute("web_search", { query: "demo" }))).message)
      .toBe(JSON.stringify([{ action: "web_search", resource: "demo" }]))
    expect(calls).toBe(3)
  }))))

test("Mwmbl encodes queries, filters unsafe links before limiting and forwards cancellation", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const query = "中文 & TypeScript + #1"
    const requests: Array<{ url: string; init: RequestInit }> = []
    const app = yield* App.launch(
      webToolsPlugin({
        searchProvider: "mwmbl",
        request: async (url, init) => {
          requests.push({ url, init })
          return Response.json({
            results: [
              { title: "HTTP", url: "http://example.org" },
              { title: "Credentials", url: "https://user@example.org" },
              { title: "Blank", url: "javascript:alert(1)" },
              { title: "One", url: "https://example.org/1", content: "Snippet" },
              { title: "Two", url: "https://example.org/2", content: null },
              { title: "Three", url: "https://example.org/3" }
            ]
          })
        }
      }).pipe(Plugin.provide(toolsPlugin()))
    )
    const tools = yield* app.registry.get(Tools)
    expect((yield* tools.list).map(({ name }) => name)).toEqual(["web_search"])
    expect(yield* tools.execute("web_search", { query, limit: 2 })).toEqual([
      { title: "One", url: "https://example.org/1", snippet: "Snippet" },
      { title: "Two", url: "https://example.org/2", snippet: "" }
    ])
    expect(requests).toHaveLength(1)
    const { url, init } = requests[0]!
    expect(url).toBe("https://api.mwmbl.org/api/v2/search/?" + new URLSearchParams({ q: query }))
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" })
    expect(init.signal).toBeInstanceOf(AbortSignal)
  }))))

test("Mwmbl rejects oversized, malformed and rate-limited responses without exposing server data", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const responses = [
      Response.json({ results: [], padding: "a".repeat(512 * 1024) }),
      Response.json({ unexpected: "private" }),
      new Response("private", { status: 429 }),
      Response.json({ results: [] })
    ]
    const app = yield* App.launch(
      webToolsPlugin({
        searchProvider: "mwmbl",
        request: async () => responses.shift()!
      }).pipe(Plugin.provide(toolsPlugin()))
    )
    const tools = yield* app.registry.get(Tools)
    const search = tools.execute("web_search", { query: "demo" })
    expect((yield* Effect.flip(search)).message).toBe("Invalid Mwmbl response")
    expect((yield* Effect.flip(search)).message).toBe("Web request failed")
    expect((yield* Effect.flip(search)).message).toBe("Mwmbl search failed (HTTP 429)")
    expect(yield* search).toEqual([])
  }))))
