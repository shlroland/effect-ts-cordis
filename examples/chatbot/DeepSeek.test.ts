import { OpenAiLanguageModel } from "@effect/ai-openai"
import { AgentLoop, Llm, requestPrefix, SessionManager } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { ConfigProvider, Effect, Schema, Stream } from "effect"
import { deepSeek } from "./DeepSeek.ts"

const request = { provider: "deepseek", model: "m-a", reasoningEffort: "low", prompt: "Hello" }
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
  yield* llm.registerProvider(request.provider, provider)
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
    const same = { model: request.model, reasoning: { effort: "low", summary: "auto" } } as const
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
        model: request.model,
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
    for (const input of [request, { ...request, model: "m-b" }, { ...request, reasoningEffort: "high" }]) {
      const prefix = yield* requestPrefix(input)
      if (prefix) digests.add(prefix.digest)
      yield* llm.generate(input)
      expect(bodies.at(-1)).toMatchObject({ model: input.model, reasoning: { effort: input.reasoningEffort } })
    }
    expect(digests.size).toBe(3)
    expect(bodies).toHaveLength(3)
  }))))

test("DeepSeek normalizes disabled reasoning and rejects unsupported efforts", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, bodies } = yield* setup
    const { provider, model, prompt } = request
    yield* llm.generate({ provider, model, prompt })
    for (const reasoningEffort of ["off", "none", "low", "high", "max"]) {
      yield* llm.generate({ ...request, reasoningEffort })
    }
    const error = yield* llm.generate({ ...request, reasoningEffort: "medium" }).pipe(Effect.flip)
    expect(error.message).toBe("Unsupported DeepSeek reasoning effort: medium")
    expect(bodies).toEqual(
      ["none", "none", "none", "low", "high", "max"].map((effort) =>
        expect.objectContaining({ model, reasoning: { effort } })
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
    expect(bodies).toEqual([expect.objectContaining({ model: request.model })])
    expect((yield* session.records).map(({ data }) => data)).toEqual([
      expect.objectContaining({ kind: "turn-started" }),
      { kind: "user", text: request.prompt },
      expect.objectContaining({ kind: "turn-ended", status: "failed" })
    ])
  }))))
