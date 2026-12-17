import { AgentLoop, Llm, Model, SessionManager, Tools, withOutput } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Cause, ConfigProvider, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect"
import { join } from "node:path"
import { deepSeek } from "../../examples/chatbot/DeepSeek.ts"

test("the default DeepSeek model can run a Responses tool before response.completed", () => runToolTurn())

test("closing the registration scope rejects new requests while the active Responses stream finishes", () =>
  runToolTurn("registration"))

test("closing the request scope aborts the Responses stream and records the interrupted turn", () =>
  runToolTurn("request"))

async function runToolTurn(close?: "registration" | "request") {
  const ran = Promise.withResolvers<void>()
  const firstText = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const disconnected = Promise.withResolvers<void>()
  const output: Array<string> = []
  let responseCompleted = false
  let executions = 0
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const step = ++requests
      if (step > 2) return new Response("Unexpected extra request", { status: 400 })
      expect(new URL(request.url).pathname).toBe("/responses")
      expect(request.headers.get("authorization")).toBe("Bearer test-key")
      const body = Schema.decodeUnknownSync(Schema.Struct({
        stream: Schema.Boolean,
        model: Schema.String,
        store: Schema.Boolean,
        max_output_tokens: Schema.Number,
        reasoning: Schema.Struct({ effort: Schema.String }),
        tools: Schema.Array(Schema.Unknown),
        input: Schema.Array(Schema.Unknown)
      }))(await request.json())
      expect(body).toMatchObject({
        stream: true,
        model: "deepseek-flash",
        store: false,
        reasoning: { effort: "none" },
        max_output_tokens: 256
      })
      const response = { id: `resp_${step}`, model: "deepseek-flash", created_at: 1 }
      const encoder = new TextEncoder()
      return new Response(
        new ReadableStream({
          async start(controller) {
            const send = (type: string, payload: object) =>
              controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`))
            send("response.created", { response })
            if (step === 1) {
              expect(body.tools).toContainEqual(expect.objectContaining({ name: "signal" }))
              const item = { id: "fc_1", type: "function_call", call_id: "call_1", name: "signal", arguments: "" }
              const args = { item_id: item.id, output_index: 0 }
              send("response.output_item.added", { output_index: 0, item })
              send("response.function_call_arguments.delta", { ...args, delta: "{}" })
              send("response.function_call_arguments.done", { ...args, arguments: "{}" })
              await ran.promise
              send("response.output_item.done", { output_index: 0, item: { ...item, arguments: "{}" } })
              responseCompleted = true
            } else {
              expect(body.input).toContainEqual(expect.objectContaining({
                type: "function_call",
                call_id: "call_1",
                name: "signal"
              }))
              expect(body.input).toContainEqual({
                type: "function_call_output",
                call_id: "call_1",
                output: "tool result"
              })
              const message = { item_id: "msg_2", output_index: 0, content_index: 0 }
              request.signal.addEventListener("abort", () => disconnected.resolve(), { once: true })
              send("response.output_text.delta", { ...message, delta: "Do" })
              await resume.promise
              if (request.signal.aborted) return
              send("response.output_text.delta", { ...message, delta: "ne" })
            }
            send("response.completed", { response })
            controller.close()
          }
        }),
        { headers: { "content-type": "text/event-stream" } }
      )
    }
  })
  try {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
        const llm = yield* launched.registry.get(Llm)
        const tools = yield* launched.registry.get(Tools)
        const loop = yield* launched.registry.get(AgentLoop)
        const session = yield* (yield* launched.registry.get(SessionManager)).create
        const { model, provider } = yield* deepSeek.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              DEEPSEEK_BASE_URL: server.url.origin,
              DEEPSEEK_API_KEY: "test-key"
            })
          )
        )
        const ref = Model.make({ providerId: "deepseek", id: model })
        const owner = yield* Effect.scope
        const registration = yield* Scope.fork(owner)
        const request = yield* Scope.fork(owner)
        yield* llm.registerProvider(ref.providerId, provider, { supportsMaxOutputTokens: true })
          .pipe(Scope.provide(registration))
        yield* tools.register({
          name: "signal",
          description: "Signal the test server",
          inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
          run: () =>
            Effect.gen(function*() {
              expect(responseCompleted).toBe(false)
              expect((yield* session.records.pipe(Effect.orDie)).slice(-2).map(({ data }) => data)).toEqual([
                { kind: "tool-queued", id: "call_1", name: "signal", input: {} },
                { kind: "tool-started", id: "call_1" }
              ])
              executions++
              ran.resolve()
              return "tool result"
            })
        })
        const turn = yield* loop.runTurn({ model: ref, session, text: "Run signal.", maxOutputTokens: 256 }).pipe(
          withOutput(({ text }) => {
            output.push(text)
            firstText.resolve()
          }),
          Effect.forkIn(request)
        )
        yield* Effect.raceFirst(Effect.promise(() => firstText.promise), Fiber.join(turn))
        expect(output).toEqual(["Do"])
        if (close === "registration") {
          yield* Scope.close(registration, Exit.void)
          const error = yield* llm.stream({ model: ref, prompt: "New request." }).pipe(Stream.runDrain, Effect.flip)
          expect(error).toMatchObject({ _tag: "LlmError", message: "Unknown provider: deepseek" })
        }
        if (close === "request") {
          yield* Scope.close(request, Exit.void)
          const exit = yield* Fiber.await(turn)
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          yield* Effect.promise(() => disconnected.promise)
          expect(output).toEqual(["Do"])
          expect((yield* session.records).slice(-2).map(({ data }) => data)).toMatchObject([
            { kind: "assistant", text: "Do", interrupted: true },
            { kind: "turn-ended", status: "interrupted" }
          ])
        } else {
          resume.resolve()
          expect(yield* Fiber.join(turn)).toBe("Done")
          expect(output).toEqual(["Do", "ne"])
          expect((yield* session.records).at(-1)?.data).toMatchObject({ kind: "turn-ended", status: "completed" })
        }
        expect(requests).toBe(2)
        expect(executions).toBe(1)
      })).pipe(Effect.timeout("3 seconds"))
    )
  } finally {
    ran.resolve()
    resume.resolve()
    await server.stop(true)
  }
}
