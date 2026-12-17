import { AgentLoop, Llm, Model, SessionManager, Tools } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { ConfigProvider, Effect, Schema } from "effect"
import { join } from "node:path"
import { deepSeek } from "../../examples/chatbot/DeepSeek.ts"

test("the default DeepSeek model can run a Responses tool before response.completed", async () => {
  const ran = Promise.withResolvers<void>()
  let responseCompleted = false
  let executions = 0
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe("/responses")
      expect(request.headers.get("authorization")).toBe("Bearer test-key")
      const body = Schema.decodeUnknownSync(Schema.Struct({
        stream: Schema.Boolean,
        model: Schema.String,
        store: Schema.Boolean,
        reasoning: Schema.Struct({ effort: Schema.String }),
        tools: Schema.Array(Schema.Unknown),
        input: Schema.Array(Schema.Unknown)
      }))(await request.json())
      expect(body).toMatchObject({ stream: true, model: "deepseek-flash", store: false, reasoning: { effort: "none" } })
      const step = ++requests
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
              send("response.output_text.delta", { item_id: "msg_2", output_index: 0, content_index: 0, delta: "Done" })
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
        yield* llm.registerProvider(ref.providerId, provider)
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
        expect(yield* loop.runTurn({ model: ref, session, text: "Run signal." })).toBe(
          "Done"
        )
        expect(requests).toBe(2)
        expect(executions).toBe(1)
      })).pipe(Effect.timeout("3 seconds"))
    )
  } finally {
    ran.resolve()
    await server.stop(true)
  }
})
