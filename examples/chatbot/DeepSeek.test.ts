import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai"
import { AgentLoop, Llm, Model, Provider, requestPrefix, SessionManager } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, spyOn, test } from "bun:test"
import { ConfigProvider, Effect, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { deepSeek } from "./DeepSeek.ts"

const request = { model: Model.make({ providerId: "deepseek", id: "m-a", reasoningEffort: "low" }), prompt: "Hello" }
const decodeRequest = Schema.decodeUnknownSync(
  Schema.Struct({ model: Schema.String, stream: Schema.optional(Schema.Boolean) })
)

const setup = Effect.gen(function*() {
  const bodies: Array<unknown> = []
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const body: unknown = await req.json()
          bodies.push(body)
          const { model, stream } = decodeRequest(body)
          const response = { id: "resp", model, created_at: 1, status: "completed" }
          if (stream) {
            const events = [
              { type: "response.created", response },
              { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "OK" },
              { type: "response.completed", response }
            ]
            return new Response(
              events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
              {
                headers: { "content-type": "text/event-stream" }
              }
            )
          }
          return Response.json({
            ...response,
            object: "response",
            output: [{
              type: "message",
              id: "msg",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "OK", annotations: [] }]
            }]
          })
        }
      })
    ),
    (server) => Effect.promise(() => server.stop(true))
  )
  const { launched: { registry } } = yield* boot({ profileDir: import.meta.dir })
  const llm = yield* registry.get(Llm)
  const { provider } = yield* deepSeek.pipe(Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({ DEEPSEEK_BASE_URL: server.url.origin, DEEPSEEK_API_KEY: "test-key" })
  ))
  yield* llm.registerProvider(request.model.providerId, provider)
  return { llm, registry, bodies }
})

test("generate and stream reject changed or removed model and effort before sending", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, bodies } = yield* setup
    const conflicts = [
      ["model", { model: "m-b" }],
      ["model", { model: undefined }],
      ["reasoning.effort", { reasoning: { effort: "high" } }],
      ["reasoning.effort", { reasoning: { summary: "auto" } }],
      ["reasoning.effort", { reasoning: {} }],
      ["reasoning.effort", { reasoning: undefined }]
    ] as const
    const generate = llm.generate(request).pipe(Effect.asVoid)
    const stream = llm.stream(request).pipe(Stream.runDrain)
    for (const [field, override] of conflicts) {
      for (const call of [generate, stream]) {
        const error = yield* call.pipe(OpenAiLanguageModel.withConfigOverride(override), Effect.flip)
        expect(error).toMatchObject({ _tag: "LlmError", message: `DeepSeek override conflicts with ${field}` })
        expect(error.reason).toBeUndefined()
      }
    }
    expect(bodies).toHaveLength(0)
  }))))

test("allowed overrides reach Responses with the selected model and effort", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, bodies } = yield* setup
    const same = { model: request.model.id, reasoning: { effort: "low", summary: "auto" } } as const
    const reply = yield* llm.generate(request).pipe(OpenAiLanguageModel.withConfigOverride(same))
    expect(reply.text).toBe("OK")
    const parts = yield* llm.stream(request).pipe(
      Stream.runCollect,
      OpenAiLanguageModel.withConfigOverride({ max_output_tokens: 42 })
    )
    expect(parts).toContainEqual(expect.objectContaining({ type: "text-delta", delta: "OK" }))
    expect(bodies).toEqual([
      expect.objectContaining(same),
      expect.objectContaining({
        model: request.model.id,
        stream: true,
        reasoning: { effort: "low" },
        max_output_tokens: 42
      })
    ])
  }))))

test("explicit model and effort changes reach Responses with distinct usage fingerprints", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, bodies } = yield* setup
    const digests = new Set<string>()
    for (
      const input of [request, { ...request, model: { ...request.model, id: Model.Id.make("m-b") } }, {
        ...request,
        model: { ...request.model, reasoningEffort: "high" }
      }]
    ) {
      const prefix = yield* requestPrefix(input)
      if (prefix) digests.add(prefix.digest)
      yield* llm.generate(input)
      expect(bodies.at(-1)).toMatchObject({ model: input.model.id, reasoning: { effort: input.model.reasoningEffort } })
    }
    expect(digests.size).toBe(3)
    expect(bodies).toHaveLength(3)
  }))))

test("DeepSeek normalizes disabled reasoning and rejects unsupported efforts", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, bodies } = yield* setup
    const { providerId, id } = request.model
    const model = { providerId, id }
    yield* llm.generate({ ...request, model })
    for (const reasoningEffort of ["off", "none", "low", "high", "max"]) {
      yield* llm.generate({ ...request, model: { ...model, reasoningEffort } })
    }
    const error = yield* llm.generate({ ...request, model: { ...model, reasoningEffort: "medium" } }).pipe(Effect.flip)
    expect(error.message).toBe("Unsupported DeepSeek reasoning effort: medium")
    expect(bodies).toEqual(
      ["none", "none", "none", "low", "high", "max"].map((effort) =>
        expect.objectContaining({ model: id, reasoning: { effort } })
      )
    )
  }))))

test("a conflicting turn leaves no assistant or tool records and does not affect a concurrent request", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, registry, bodies } = yield* setup
    const session = yield* (yield* registry.get(SessionManager)).create
    const loop = yield* registry.get(AgentLoop)
    const [error, reply] = yield* Effect.all([
      loop.runTurn({ ...request, session, text: request.prompt }).pipe(
        OpenAiLanguageModel.withConfigOverride({ model: "m-b" }),
        Effect.flip
      ),
      llm.generate(request)
    ], { concurrency: "unbounded" })
    expect(error).toMatchObject({ _tag: "LlmError", message: "DeepSeek override conflicts with model" })
    expect(reply.text).toBe("OK")
    expect(bodies).toEqual([expect.objectContaining({ model: request.model.id })])
    const records = yield* session.records
    expect(JSON.stringify(records)).not.toContain("test-key")
    expect(records.map(({ data }) => data)).toEqual([
      expect.objectContaining({ kind: "turn-started" }),
      { kind: "user", text: request.prompt },
      expect.objectContaining({ kind: "turn-ended", status: "failed" })
    ])
  }))))

const configLayer = (values: Record<string, string>, preserveEmptyStrings = false) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(values, { preserveEmptyStrings }))

test("invalid DeepSeek settings fail before client creation without exposing the input", async () => {
  const secret = "sensitive-test-value"
  const invalid = [
    ["DEEPSEEK_API_KEY", ["", "  ", ` ${secret}`, `${secret} `, "a b", "a\nb", "a\u0000b", "aé"]],
    ["DEEPSEEK_MODEL", ["", "  ", ` ${secret}`, `${secret} `]],
    ["DEEPSEEK_BASE_URL", [
      "",
      "  ",
      "relative/path",
      "ftp://example.invalid",
      `https://user:${secret}@example.invalid`,
      `https://example.invalid/?key=${secret}`,
      `https://example.invalid/#${secret}`,
      "https://example.invalid/?",
      "https://example.invalid/#"
    ]]
  ] as const
  const build = spyOn(OpenAiClient, "make")
  try {
    await Effect.runPromise(Effect.gen(function*() {
      const missing = yield* deepSeek.pipe(Effect.provide(configLayer({})), Effect.flip)
      expect(missing).toMatchObject({ _tag: "DeepSeekConfigError", field: "DEEPSEEK_API_KEY" })
      for (const [field, values] of invalid) {
        for (const value of values) {
          const layer = configLayer({ DEEPSEEK_API_KEY: secret, [field]: value }, true)
          const error = yield* deepSeek.pipe(Effect.provide(layer), Effect.flip)
          expect(error).toMatchObject({ _tag: "DeepSeekConfigError", field })
          expect(error.message).toContain(field)
          expect(String(error) + JSON.stringify(error)).not.toContain(secret)
        }
      }
    }))
    expect(build).not.toHaveBeenCalled()
  } finally {
    build.mockRestore()
  }
})

test("DeepSeek defaults apply only to missing settings and explicit overrides take priority", () =>
  Effect.runPromise(Effect.gen(function*() {
    const base = configLayer({ DEEPSEEK_API_KEY: "base-key", DEEPSEEK_MODEL: "", DEEPSEEK_BASE_URL: "" })
    const defaults = yield* deepSeek.pipe(Effect.provide(base))
    expect(defaults.model).toBe("deepseek-flash")
    const overrides = ConfigProvider.fromUnknown({ DEEPSEEK_MODEL: "custom/chat-v2" })
    const fallback = ConfigProvider.fromUnknown({ DEEPSEEK_API_KEY: "base-key", DEEPSEEK_MODEL: "old" })
    const configured = yield* deepSeek.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.orElse(overrides, fallback)))
    )
    expect(configured.model).toBe("custom/chat-v2")
  })))

test("routes share a client within one connection and keep separate gateways and keys isolated", async () => {
  const build = spyOn(OpenAiClient, "make")
  const sent: Array<string> = []
  const send = Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const req = new Request(String(url), init)
    sent.push(`${req.url} ${req.headers.get("authorization")} ${decodeRequest(await req.json()).model}`)
    return new Response(null, { status: 400 })
  }, { preconnect: fetch.preconnect })
  try {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const { launched: { registry } } = yield* boot({ profileDir: import.meta.dir })
        const llm = yield* registry.get(Llm)
        const first = yield* deepSeek.pipe(Effect.provide(configLayer({ DEEPSEEK_API_KEY: "first" })))
        const second = yield* deepSeek.pipe(Effect.provide(configLayer({
          DEEPSEEK_API_KEY: "second",
          DEEPSEEK_BASE_URL: "http://127.0.0.1:4321/v1/"
        })))
        yield* llm.registerProvider(Provider.Id.make("main"), first.provider)
        yield* llm.registerProvider(Provider.Id.make("summary"), first.provider)
        yield* llm.registerProvider(Provider.Id.make("other"), second.provider)
        for (const provider of ["main", "other", "summary"]) {
          yield* llm.generate({ model: Model.make({ providerId: provider, id: provider + "-model" }), prompt: "hello" })
            .pipe(Effect.flip)
        }
      })).pipe(Effect.provideService(FetchHttpClient.Fetch, send))
    )
    expect(build).toHaveBeenCalledTimes(2)
    expect(sent).toEqual([
      "https://api.deepseek.com/responses Bearer first main-model",
      "http://127.0.0.1:4321/v1/responses Bearer second other-model",
      "https://api.deepseek.com/responses Bearer first summary-model"
    ])
  } finally {
    build.mockRestore()
  }
})
