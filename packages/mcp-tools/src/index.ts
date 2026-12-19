import { makeTool, ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import { Ajv2020 } from "ajv/dist/2020.js"
import { Effect, Schema } from "effect"

const Options = Schema.Struct({
  server: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]+$/)),
  allow: Schema.optional(Schema.Array(Schema.NonEmptyString))
})
const HttpOptions = Schema.Struct({ ...Options.fields, url: Schema.NonEmptyString })
export type McpOptions = typeof Options.Type & { readonly transport: () => Transport }

const failure = (message: string) => new ToolError({ message })
const request = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: () => failure(`MCP ${operation} failed`) }).pipe(
    Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail(failure(`MCP ${operation} timed out`)) })
  )

const register = Effect.fnUntraced(function*(options: McpOptions) {
  const tools = yield* Tools
  const client = yield* Effect.acquireRelease(
    Effect.sync(() => new Client({ name: "etsc", version: "1" })),
    (client) => Effect.promise(() => client.close()).pipe(Effect.ignoreCause)
  )
  yield* request("connect", (signal) => client.connect(options.transport(), { signal }))
  let cursor: string | undefined
  let pages = 0
  do {
    if (++pages > 100) return yield* failure("MCP tool page limit exceeded")
    const page = yield* request(
      "list",
      (signal) => client.listTools(cursor === undefined ? {} : { cursor }, { signal })
    )
    for (const remote of page.tools) {
      if (options.allow && !options.allow.includes(remote.name)) continue
      const name = `mcp__${options.server}__${remote.name}`
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return yield* failure(`Invalid MCP tool name: ${name}`)
      const jsonSchema = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(remote.inputSchema)
      const validate = yield* Effect.try({
        try: () => new Ajv2020({ strict: false, ownProperties: true, validateFormats: false }).compile(jsonSchema),
        catch: () => failure(`Invalid MCP schema for ${name}`)
      })
      if (jsonSchema["$async"]) return yield* failure("Async MCP schemas unsupported")
      yield* tools.register(makeTool({
        name,
        description: remote.description ?? remote.name,
        jsonSchema,
        inputSchema: Schema.toStandardSchemaV1(
          Schema.JsonObject.check(
            Schema.makeFilter((input) => validate(input) === true || "Input does not match MCP schema")
          )
        ),
        permission: { action: "mcp", resolve: () => Effect.succeed({ resource: `${options.server}/${remote.name}` }) },
        run: Effect.fnUntraced(function*(input) {
          const result = yield* request(
            name,
            (signal) => client.callTool({ name: remote.name, arguments: input }, undefined, { signal })
          )
          if (result.isError) return yield* failure(`MCP tool ${name} reported an error`)
          const output = { content: result.content, structuredContent: result.structuredContent ?? null }
          if (new TextEncoder().encode(JSON.stringify(output)).length > 65536) {
            return yield* failure("MCP result exceeds 64 KiB")
          }
          return yield* Schema.decodeUnknownEffect(Schema.JsonObject)(output).pipe(
            Effect.mapError(() => failure("Invalid MCP result"))
          )
        })
      }))
    }
    cursor = page.nextCursor
  } while (cursor !== undefined)
})

export const mcpToolsPlugin = (options: McpOptions) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(Options)(options)
    yield* register({ ...config, transport: options.transport })
  }).pipe(Plugin.requires([Tools]))

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(HttpOptions)(entry.config)
    const url = URL.parse(config.url)
    if (!url || url.protocol !== "https:" || url.username || url.password) {
      return yield* failure("Expected HTTPS MCP endpoint")
    }
    yield* register({
      ...config,
      transport: () => new StreamableHTTPClientTransport(url, { requestInit: { redirect: "error" } })
    })
  }).pipe(Plugin.requires([Tools]))
