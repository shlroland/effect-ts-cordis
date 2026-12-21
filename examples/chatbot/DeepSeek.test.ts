import { OpenAiClient, OpenAiLanguageModel, type OpenAiSchema } from "@effect/ai-openai"
import {
  AgentEvents,
  AgentLoop,
  Agents,
  compactionRecord,
  Llm,
  llmPlugin,
  Model,
  plugin as runtime,
  Provider,
  requestPrefix,
  SessionManager,
  Tools,
  withOutput
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { ContextCompaction, contextCompactionPlugin } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { memorySessionPersistencePlugin } from "@etsc/session-persistence"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { type TokenMeasurement, TokenMeter } from "@etsc/token-meter"
import { expect, spyOn, test } from "bun:test"
import { ConfigProvider, Effect, FileSystem, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { deepSeek } from "./DeepSeek.ts"

const request = { model: Model.make({ providerId: "deepseek", id: "m-a", reasoningEffort: "low" }), prompt: "Hello" }
const decodeRequest = Schema.decodeUnknownSync(
  Schema.Struct({ model: Schema.String, stream: Schema.optional(Schema.Boolean) })
)

type ResponseEvent = { readonly type: string } & Readonly<Record<string, unknown>>
type LocalResponder = (request: ReturnType<typeof decodeRequest>) => Response | undefined
const encodeEvent = (event: ResponseEvent) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
const sse = (events: ReadonlyArray<ResponseEvent>) =>
  new Response(events.map(encodeEvent).join(""), { headers: { "content-type": "text/event-stream" } })

const localProvider = Effect.fnUntraced(function*({
  isIncomplete = () => false,
  usage,
  respond
}: {
  readonly isIncomplete?: (model: string) => boolean
  readonly usage?: OpenAiSchema.ResponseUsage | undefined
  readonly respond?: LocalResponder
} = {}) {
  const bodies: Array<unknown> = []
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const body: unknown = await req.json()
          bodies.push(body)
          const request = decodeRequest(body)
          const scripted = respond?.(request)
          if (scripted !== undefined) return scripted
          const { model, stream } = request
          const incomplete = isIncomplete(model)
          const response = {
            id: "resp",
            model,
            created_at: 1,
            status: incomplete ? "incomplete" : "completed",
            ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {})
          }
          const result = usage === undefined ? response : { ...response, usage }
          if (stream) {
            return sse([
              { type: "response.created", response },
              { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "OK" },
              { type: incomplete ? "response.incomplete" : "response.completed", response: result }
            ])
          }
          return Response.json({
            ...result,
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
  const { provider } = yield* deepSeek.pipe(Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({ DEEPSEEK_BASE_URL: server.url.origin, DEEPSEEK_API_KEY: "test-key" })
  ))
  return { bodies, provider }
})

const setup = Effect.gen(function*() {
  const { bodies, provider } = yield* localProvider()
  const { launched: { registry } } = yield* boot({ profileDir: import.meta.dir })
  const llm = yield* registry.get(Llm)
  yield* llm.registerProvider(request.model.providerId, provider, {
    supportsMaxOutputTokens: true,
    models: [{ id: request.model.id, maxOutputTokens: 128 }]
  })
  return { llm, registry, bodies }
})

const overflow = { code: "context_length_exceeded", message: "The request exceeds the context window" }
const httpFailure = (status: number, code: string) => Response.json({ error: { ...overflow, code } }, { status })
const overflowResponse = (model: string) =>
  ({
    id: "failed",
    model,
    created_at: 1,
    status: "failed",
    error: overflow
  }) as const

const httpErrors = [
  [400, overflow.code, "InvalidRequestError", "context-overflow"],
  [400, "invalid_model", "InvalidRequestError", undefined],
  [429, "rate_limit_exceeded", "RateLimitError", undefined],
  [500, "server_error", "InternalProviderError", undefined]
] as const

for (const [status, code, tag, reason] of httpErrors) {
  test(`Responses HTTP ${status} ${code} keeps its cause in generate and stream`, () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { bodies, provider } = yield* localProvider({ respond: () => httpFailure(status, code) })
      const { registry } = yield* App.launch(llmPlugin())
      const llm = yield* registry.get(Llm)
      yield* llm.registerProvider(request.model.providerId, provider)
      for (const effect of [llm.generate(request).pipe(Effect.asVoid), llm.stream(request).pipe(Stream.runDrain)]) {
        const failure = yield* Effect.flip(effect)
        expect(failure._tag).toBe("LlmError")
        expect(failure.reason).toBe(reason)
        expect(failure.cause).toMatchObject({
          _tag: "AiError",
          reason: { _tag: tag, metadata: { openai: { errorCode: code } }, http: { response: { status } } }
        })
      }
      expect(bodies).toHaveLength(2)
    }))))
}

for (const shape of ["error", "nested error", "response.failed"] as const) {
  test(`Responses SSE ${shape} preserves the context overflow code`, () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { bodies, provider } = yield* localProvider({
        respond: ({ model }) =>
          sse([
            shape === "response.failed"
              ? { type: "response.failed", response: overflowResponse(model) }
              : shape === "nested error"
              ? { type: "error", error: { ...overflow, param: null } }
              : { type: "error", ...overflow, param: null }
          ])
      })
      const { registry } = yield* App.launch(llmPlugin())
      const llm = yield* registry.get(Llm)
      yield* llm.registerProvider(request.model.providerId, provider)
      const failure = yield* llm.stream(request).pipe(Stream.runDrain, Effect.flip)
      expect(failure).toMatchObject({
        _tag: "LlmError",
        reason: "context-overflow",
        message: overflow.message,
        cause: overflow
      })
      expect(bodies).toHaveLength(1)
    }))))
}

const evidence = "Prior evidence for ETSC-42. ".repeat(16)
const followUp = "Continue working on ETSC-42."

const setupRecovery = Effect.fnUntraced(function*(respond: LocalResponder) {
  const { bodies, provider } = yield* localProvider({ respond })
  const { model } = request
  const { registry } = yield* App.launch(Plugin.mergeAll(
    runtime(),
    memorySessionPersistencePlugin(),
    contextCompactionPlugin({
      provider: model.providerId,
      model: "brief",
      summaryWindow: 4096,
      summaryOutputReserve: 256,
      keepRecentTurns: 0,
      automatic: { contextWindow: 4096, outputReserve: 512 }
    })
  ))
  yield* (yield* registry.get(Llm)).registerProvider(model.providerId, provider)
  const agent = yield* (yield* registry.get(Agents)).create({ model })
  expect(yield* agent.send(evidence)).toBe("OK")
  return { agent, bodies, registry }
})

for (const [transport, failures] of [["HTTP", 1], ["SSE", 1], ["SSE", 2]] as const) {
  const outcome = failures === 1 ? "recovers once" : "stops when the retry overflows"
  test(`Responses ${transport} overflow before output ${outcome}`, () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const chat = request.model.id
      let remaining = 0
      const { agent, bodies } = yield* setupRecovery(({ model }) => {
        if (model !== chat || remaining === 0) return
        remaining--
        return transport === "HTTP"
          ? httpFailure(400, overflow.code)
          : sse([{ type: "response.failed", response: overflowResponse(model) }])
      })
      remaining = failures
      if (failures === 1) {
        expect(yield* agent.send(followUp)).toBe("OK")
      } else {
        expect(yield* Effect.flip(agent.send(followUp))).toMatchObject({
          _tag: "LlmError",
          reason: "context-overflow"
        })
      }
      expect(bodies).toHaveLength(4)
      expect(bodies.map((body) => decodeRequest(body))).toMatchObject([
        { model: chat, stream: true },
        { model: chat, stream: true },
        { model: "brief" },
        { model: chat, stream: true }
      ])
      expect(bodies[2]).not.toMatchObject({ stream: true })
      expect(JSON.stringify(bodies[2])).toContain(evidence)
      expect(JSON.stringify(bodies[2])).not.toContain(followUp)
      expect(JSON.stringify(bodies[3])).toContain("<history-summary>")
      expect(JSON.stringify(bodies[3])).not.toContain(evidence)
      expect(JSON.stringify(bodies[3])).toContain(followUp)
      const history = yield* agent.session.history
      expect(history.filter((record) => record.kind === "user" && record.text === followUp)).toHaveLength(1)
      const records = yield* agent.session.records
      expect(records.filter(({ type }) => type === compactionRecord)).toHaveLength(1)
      expect(records.at(-1)?.data).toMatchObject({
        kind: "turn-ended",
        status: failures === 1 ? "completed" : "failed"
      })
    }))))
}

for (const [status, code, tag] of httpErrors.slice(1)) {
  test(`AgentLoop keeps Responses HTTP ${status} ${code} without compaction or retry`, () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      let reject = false
      const { agent, bodies } = yield* setupRecovery(() => reject ? httpFailure(status, code) : undefined)
      reject = true
      const failure = yield* Effect.flip(agent.send(followUp))
      if (failure._tag !== "LlmError") throw failure
      expect(failure.reason).toBeUndefined()
      expect(failure.cause).toMatchObject({ reason: { _tag: tag } })
      expect(bodies).toHaveLength(2)
      const records = yield* agent.session.records
      expect(records.filter(({ type }) => type === compactionRecord)).toHaveLength(0)
      expect(records.at(-1)?.data).toMatchObject({ kind: "turn-ended", status: "failed" })
    }))))
}

test("Responses SSE overflow after text keeps the partial output without retry", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    let reject = false
    const { agent, bodies } = yield* setupRecovery(({ model }) =>
      reject
        ? sse([
          { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "Partial" },
          { type: "response.failed", response: overflowResponse(model) }
        ])
        : undefined
    )
    reject = true
    const output: Array<string> = []
    const failure = yield* agent.send(followUp).pipe(withOutput(({ text }) => output.push(text)), Effect.flip)
    expect(failure).toMatchObject({ _tag: "LlmError", reason: "context-overflow" })
    expect(bodies).toHaveLength(2)
    expect(output).toEqual(["Partial"])
    const records = yield* agent.session.records
    expect(records.filter(({ type }) => type === compactionRecord)).toHaveLength(0)
    expect(records.slice(-2).map(({ data }) => data)).toMatchObject([
      { kind: "assistant-incomplete", text: "Partial", reason: "context-overflow" },
      { kind: "turn-ended", status: "failed" }
    ])
  }))))

test("Responses SSE overflow after a tool result keeps the tool records without executing it again", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    let reject = false
    const committed = Promise.withResolvers<void>()
    const { agent, bodies, registry } = yield* setupRecovery(({ model }) => {
      if (!reject) return
      const encoder = new TextEncoder()
      const item = { id: "fc_1", type: "function_call", call_id: "call_1", name: "signal", arguments: "" }
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(
              encoder.encode(encodeEvent({ type: "response.output_item.added", output_index: 0, item }))
            )
            controller.enqueue(encoder.encode(encodeEvent({
              type: "response.function_call_arguments.done",
              item_id: item.id,
              output_index: 0,
              arguments: "{}"
            })))
            await committed.promise
            controller.enqueue(
              encoder.encode(encodeEvent({ type: "response.failed", response: overflowResponse(model) }))
            )
            controller.close()
          }
        }),
        { headers: { "content-type": "text/event-stream" } }
      )
    })
    let executions = 0
    yield* (yield* registry.get(Tools)).register({
      name: "signal",
      description: "Record one tool execution.",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () =>
        Effect.sync(() => {
          executions++
          return "Tool done"
        })
    })
    yield* (yield* agent.events.subscribe).pipe(
      Stream.filter(({ kind }) => kind === "tool-result"),
      Stream.take(1),
      Stream.runForEach(() => Effect.sync(() => committed.resolve())),
      Effect.forkScoped
    )
    reject = true
    const failure = yield* Effect.flip(agent.send(followUp))
    expect(failure).toMatchObject({ _tag: "LlmError", reason: "context-overflow" })
    expect(bodies).toHaveLength(2)
    expect(executions).toBe(1)
    const records = yield* agent.session.records
    expect(records.filter(({ type }) => type === compactionRecord)).toHaveLength(0)
    expect(records.slice(-4).map(({ data }) => data)).toMatchObject([
      { kind: "tool-queued", id: "call_1", name: "signal" },
      { kind: "tool-started", id: "call_1" },
      { kind: "tool-result", id: "call_1", result: { kind: "success", value: "Tool done" } },
      { kind: "turn-ended", status: "failed" }
    ])
  }))))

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

test("explicit output limits reject SDK conflicts before sending and preserve the input fingerprint", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, bodies } = yield* setup
    const limited = { ...request, maxOutputTokens: 128 }
    const generate = llm.generate(limited).pipe(Effect.asVoid)
    const stream = llm.stream(limited).pipe(Stream.runDrain)
    const message = "DeepSeek override conflicts with max_output_tokens"
    for (const max_output_tokens of [42, undefined]) {
      for (const call of [generate, stream]) {
        expect(yield* call.pipe(OpenAiLanguageModel.withConfigOverride({ max_output_tokens }), Effect.flip))
          .toMatchObject({ _tag: "LlmError", message })
      }
    }
    expect(bodies).toHaveLength(0)
    yield* generate.pipe(OpenAiLanguageModel.withConfigOverride({ max_output_tokens: 128 }))
    yield* stream
    yield* llm.generate(request)
    expect(bodies[0]).toMatchObject({ max_output_tokens: 128 })
    expect(bodies[1]).toMatchObject({ max_output_tokens: 128, stream: true })
    expect(bodies[2]).not.toHaveProperty("max_output_tokens")
    expect(yield* requestPrefix(limited)).toEqual(yield* requestPrefix(request))
  }))))

test("Responses sends independent chat and summary limits and keeps history when the summary is truncated", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    let incomplete: string | undefined = "brief"
    const { bodies, provider } = yield* localProvider({ isIncomplete: (model) => model === incomplete })
    const { registry } = yield* App.launch(Plugin.mergeAll(
      runtime(),
      memorySessionPersistencePlugin(),
      contextCompactionPlugin({
        provider: "deepseek",
        model: "brief",
        summaryWindow: 4096,
        summaryOutputReserve: 256,
        summaryMaxOutputTokens: 192,
        maxSummaryTokens: 64,
        keepRecentTurns: 0,
        automatic: { contextWindow: 4096, outputReserve: 512 }
      })
    ))
    const llm = yield* registry.get(Llm)
    const agents = yield* registry.get(Agents)
    const compact = yield* registry.get(ContextCompaction)
    const { model } = request
    yield* llm.registerProvider(model.providerId, provider, {
      supportsMaxOutputTokens: true,
      models: [{ id: model.id, maxOutputTokens: 1024 }, { id: Model.Id.make("brief"), maxOutputTokens: 192 }]
    })
    const rejected = yield* agents.create({ model, maxOutputTokens: 513 })
    const conflict = yield* rejected.send("Hello").pipe(Effect.flip)
    expect(conflict.message).toContain("exceeds the output reserve of 512")
    expect(bodies).toHaveLength(0)

    const agent = yield* agents.create({ model, maxOutputTokens: 512 })
    expect(yield* agent.send("Keep job #1. ".repeat(50))).toBe("OK")
    expect(bodies[0]).toMatchObject({ model: model.id, stream: true, max_output_tokens: 512 })
    const summary = compact.compact(agent.session, { model, prompt: "" }, { contextWindow: 4096, outputReserve: 512 })
    const before = yield* agent.session.records
    const override = yield* summary.pipe(
      OpenAiLanguageModel.withConfigOverride({ max_output_tokens: 193 }),
      Effect.flip
    )
    expect(override.message).toContain("DeepSeek override conflicts with max_output_tokens")
    expect(bodies).toHaveLength(1)
    expect(yield* agent.session.records).toEqual(before)

    const error = yield* Effect.flip(summary)
    expect(error.message).toBe("Summary stopped with reason: length")
    expect(bodies[1]).toMatchObject({ model: "brief", max_output_tokens: 192 })
    expect(bodies[1]).not.toMatchObject({ stream: true })
    expect(JSON.stringify(bodies[1])).toContain("within 64 tokens")
    expect(yield* agent.session.records).toEqual(before)

    incomplete = undefined
    expect(yield* summary).toMatchObject({ kind: "committed", commit: { summary: "OK" } })
    expect(bodies[2]).toMatchObject({ model: "brief", max_output_tokens: 192 })
    incomplete = model.id
    const chatError = yield* agent.send("Continue").pipe(Effect.flip)
    expect(chatError).toMatchObject({ _tag: "LlmError", reason: "output-limit" })
    expect(bodies[3]).toMatchObject({ model: model.id, stream: true, max_output_tokens: 512 })
    expect(bodies).toHaveLength(4)
  }))))

const reportedUsage = {
  input_tokens: 128,
  input_tokens_details: { cached_tokens: 96 },
  output_tokens: 40,
  output_tokens_details: { reasoning_tokens: 24 },
  total_tokens: 168
} satisfies OpenAiSchema.ResponseUsage

const normalizedUsage = {
  inputTokens: { total: 128, uncached: 32, cacheRead: 96 },
  outputTokens: { total: 40, text: 16, reasoning: 24 }
}

for (const usage of [reportedUsage, undefined]) {
  const scenario = usage === undefined ? "omitted" : "reported"
  test(`non-streaming Responses preserves ${scenario} usage`, () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { provider } = yield* localProvider({ usage })
      const { registry } = yield* App.launch(Plugin.mergeAll(runtime(), memorySessionPersistencePlugin()))
      const llm = yield* registry.get(Llm)
      yield* llm.registerProvider(request.model.providerId, provider)
      const reply = yield* llm.generate(request)
      expect(reply.text).toBe("OK")
      expect(reply.finishReason).toBe("stop")
      if (usage === undefined) {
        expect(Object.values(reply.usage.inputTokens).every((count) => count === undefined)).toBe(true)
        expect(Object.values(reply.usage.outputTokens).every((count) => count === undefined)).toBe(true)
      } else {
        expect(reply.usage).toMatchObject(normalizedUsage)
        expect(reply.usage.inputTokens.cacheWrite).toBeUndefined()
      }
    }))))

  test(`streaming Responses with ${scenario} usage drives the next budget check after reopening JSONL`, () =>
    Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const { bodies, provider } = yield* localProvider({ usage })
        const { model } = request
        const open = Effect.gen(function*() {
          const app = yield* App.launch(Plugin.mergeAll(
            runtime(),
            jsonlSessionPersistencePlugin({ root, compression: "none" }),
            contextCompactionPlugin({
              provider: model.providerId,
              model: "brief",
              summaryWindow: 4096,
              summaryOutputReserve: 256,
              keepRecentTurns: 0,
              automatic: { contextWindow: 232, outputReserve: 8, safetyMargin: 0 }
            })
          ))
          yield* (yield* app.registry.get(Llm)).registerProvider(model.providerId, provider)
          return app
        })
        const original = "Evidence ".repeat(84)
        const sessionId = yield* Effect.scoped(Effect.gen(function*() {
          const { registry } = yield* open
          const agent = yield* (yield* registry.get(Agents)).create({ model })
          expect(yield* agent.send(original)).toBe("OK")
          return agent.session.id
        }))

        const { registry, events } = yield* open
        const agent = yield* (yield* registry.get(Agents)).create({ sessionId, model })
        const assistant = (yield* agent.session.history).at(-1)
        if (assistant?.kind !== "assistant") throw new Error("Missing restored assistant")
        if (usage === undefined) {
          expect(assistant.usage).toBeUndefined()
        } else {
          expect(assistant.usage).toMatchObject(normalizedUsage)
        }
        const meter = yield* registry.get(TokenMeter)
        const measurements: Array<{ admitted: TokenMeasurement; local: TokenMeasurement }> = []
        yield* events.on(
          AgentEvents.PreStep,
          Effect.fnUntraced(function*(step) {
            const prefix = step.previousUsage
            expect(prefix?.usage).toEqual(assistant.usage)
            measurements.push({
              admitted: yield* meter.measure(step.request, prefix).pipe(Effect.orDie),
              local: yield* meter.measure(step.request).pipe(Effect.orDie)
            })
          })
        )
        expect(yield* agent.send("Follow up ".repeat(12))).toBe("OK")

        const dispatched = bodies.map((body) => {
          const { model, stream } = decodeRequest(body)
          return [model, stream === true]
        })
        const commits = (yield* agent.session.records).filter(({ type }) => type === compactionRecord)
        expect(measurements).toHaveLength(1)
        const [checked] = measurements
        if (usage === undefined) {
          expect(dispatched).toEqual([[model.id, true], ["brief", false], [model.id, true]])
          expect(commits).toHaveLength(1)
          expect(JSON.stringify(bodies[1])).toContain(original)
          expect(JSON.stringify(bodies[2])).toContain("<history-summary>")
          expect(checked?.admitted).toEqual(checked?.local)
          expect(checked?.admitted.source).toBe("estimated")
        } else {
          expect(dispatched).toEqual([[model.id, true], [model.id, true]])
          expect(commits).toHaveLength(0)
          expect(JSON.stringify(bodies[1])).toContain(original)
          expect(JSON.stringify(bodies[1])).not.toContain("inputTokens")
          expect(checked).toEqual({
            admitted: { source: "hybrid", measured: 128, estimated: 36, total: 164 },
            local: { source: "estimated", measured: 0, estimated: 226, total: 226 }
          })
        }
      })).pipe(Effect.provide(layer))
    ))
}

test("explicit model and effort changes reach Responses with distinct usage fingerprints", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, bodies } = yield* setup
    const digests = new Set<string>()
    for (
      const input of [
        request,
        { ...request, model: { ...request.model, id: Model.Id.make("m-b") } },
        { ...request, model: { ...request.model, reasoningEffort: "high" } }
      ]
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
