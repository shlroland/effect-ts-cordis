import { makeTool, ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { mwmblSearch } from "./Mwmbl.ts"
import { https, read, type Request } from "./WebHttp.ts"

const Url = Schema.String.check(Schema.isMaxLength(4096), Schema.makeFilter((value) => !!https(value)))
const Options = Schema.Struct({
  searchProvider: Schema.optional(Schema.Literal("mwmbl")),
  origins: Schema.optional(Schema.Array(Url.check(Schema.makeFilter((value) => {
    const url = https(value)
    return !!url && url.href === url.origin + "/"
  })))),
  maxBytes: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1048576 })))
})
const Query = Schema.Struct({
  query: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })))
})
const Results = Schema.Array(Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(512)),
  url: Url,
  snippet: Schema.String.check(Schema.isMaxLength(2048))
}))
export type WebOptions = typeof Options.Type & {
  readonly request?: Request
  readonly search?: (query: string, limit: number, signal: AbortSignal) => Promise<typeof Results.Type>
}

const fail = (message: string) => new ToolError({ message })
const timed = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error instanceof ToolError ? error : fail("Web request failed") })
    .pipe(
      Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.fail(fail("Web request timed out")) })
    )

const install = (raw: unknown, { request = fetch, search: customSearch }: WebOptions) =>
  Plugin.gen(function*() {
    const { origins = [], maxBytes = 65536, searchProvider } = yield* Schema.decodeUnknownEffect(Options)(raw)
    if (customSearch && searchProvider) return yield* fail("Choose either searchProvider or a custom search function")
    const search = searchProvider === "mwmbl" ? mwmblSearch(request) : customSearch
    const allowed = new Set(origins.map((origin) => new URL(origin).origin))
    const tools = yield* Tools
    if (allowed.size > 0) {
      const input = Schema.Struct({
        url: Url.check(Schema.makeFilter((value) => allowed.has(https(value)?.origin ?? "")))
      })
      yield* tools.register(makeTool({
        name: "web_fetch",
        description: `Read untrusted UTF-8 text or raw HTML from ${
          [...allowed].join(", ")
        }. No redirects. Limit ${maxBytes} bytes.`,
        inputSchema: Schema.toStandardSchemaV1(input),
        permission: { action: "web_fetch", resolve: ({ url }) => Effect.succeed({ resource: new URL(url).href }) },
        parallelSafe: true,
        run: ({ url }) =>
          timed(async (signal) => {
            const href = new URL(url).href
            const response = await request(href, { signal, credentials: "omit", redirect: "error" })
            return { url: href, ...await read(response, maxBytes) }
          })
      }))
    }
    if (search) {
      yield* tools.register(makeTool({
        name: "web_search",
        description: "Search the web for untrusted links and snippets. limit defaults to 5, maximum 10.",
        inputSchema: Schema.toStandardSchemaV1(Query),
        permission: { action: "web_search", resolve: ({ query }) => Effect.succeed({ resource: query }) },
        parallelSafe: !searchProvider,
        run: ({ query, limit = 5 }) =>
          timed(async (signal) => {
            const results = await search(query, limit, signal)
            return Schema.decodeUnknownSync(Results)(results.slice(0, limit))
          })
      }))
    }
    if (!search && !allowed.size) return yield* fail("Configure web origins or a search provider")
  }).pipe(Plugin.requires([Tools]))

export const webToolsPlugin = (options: WebOptions) => install(options, options)
export const plugin = (entry: { readonly config?: unknown }) => install(entry.config, {})
