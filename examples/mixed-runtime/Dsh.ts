import { AgentLoop } from "@deepseek-ai/dsh-agent-loop"
import {
  createUserMessage,
  type GenerateOptions,
  LlmAdapter,
  LlmRuntime,
  type StreamChunk,
  ToolCallId
} from "@deepseek-ai/dsh-llm"
import { SessionId, SessionStore } from "@deepseek-ai/dsh-session"
import { defineTool, ToolsService } from "@deepseek-ai/dsh-tools"
import { boot } from "@etsc/app-boot"
import { Cordis } from "@etsc/core"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"

const callId = ToolCallId("uppercase-1")

class ExampleAdapter extends LlmAdapter {
  readonly requests: Array<GenerateOptions> = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.requests.length === 1) {
      const args = JSON.stringify({ text: "hello" })
      yield { type: "block-start", index: 0, blockType: "tool-call" }
      yield { type: "tool-call-delta", index: 0, id: callId, name: "uppercase", argumentsDelta: args }
      yield {
        type: "block-end",
        index: 0,
        block: { type: "tool-call", id: callId, name: "uppercase", arguments: args }
      }
      yield { type: "finish", reason: { kind: "tool-calls" } }
      return
    }
    const result = options.messages.find((message) => message.role === "tool" && message.toolCallId === callId)
    const text = result?.content.find((block) => block.type === "text")?.text
    assert.equal(text, "HELLO")
    yield { type: "block-start", index: 0, blockType: "text" }
    yield { type: "text-delta", index: 0, text }
    yield { type: "block-end", index: 0, block: { type: "text", text } }
    yield { type: "finish", reason: { kind: "stop" } }
  }
}

export const verifyDshRuntime = () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({
      profileDir: join(import.meta.dir, "dsh-core"),
      installAnchor: join(import.meta.dir, "package.json")
    }).pipe(Effect.timeout("5 seconds"))
    const ctx = yield* Cordis.Context.from(launched)
    const loop = ctx.get("agentLoop")
    const llm = ctx.get("llm")
    const sessions = ctx.get("sessions")
    const tools = ctx.get("tools")
    assert(loop instanceof AgentLoop)
    assert(llm instanceof LlmRuntime)
    assert(sessions instanceof SessionStore)
    assert(tools instanceof ToolsService)

    const adapter = new ExampleAdapter()
    llm.registerAdapter(["example"], adapter)
    tools.register(defineTool({
      name: "uppercase",
      description: "Convert text to uppercase",
      parameters: { text: { type: "string", required: true } },
      output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
      execute: async ({ text }) => text.toUpperCase()
    }))
    const agent = yield* Effect.tryPromise(() =>
      loop.create(SessionId("example"), {
        provider: "example",
        model: "example"
      })
    )
    assert.equal(sessions.get(agent.session.id), agent.session)

    const idle = Promise.withResolvers<void>()
    const stop = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "idle") idle.resolve()
    })
    try {
      agent.followup(
        createUserMessage({ content: [{ type: "text", text: "Uppercase hello" }], source: { kind: "user" } })
      )
      yield* Effect.promise(() => idle.promise).pipe(Effect.timeout("5 seconds"))
    } finally {
      stop()
    }
    const events = agent.session.snapshotEvents()
    const toolResult = events.find((event) => event.type === "tool/result")
    assert.equal(toolResult?.data.message.toolCallId, callId)
    assert.equal(toolResult?.data.message.isError, false)
    const answer = events.findLast((event) => event.type === "assistant/message")
    assert.deepEqual(answer?.data.message.content, [{ type: "text", text: "HELLO" }])
    assert.equal(adapter.requests.length, 2)
    assert.equal(events.at(-1)?.type, "turn/end")
  })))

if (import.meta.main) {
  await verifyDshRuntime()
  process.stdout.write("DSH AgentLoop, LLM, Tools and Sessions completed a turn and shut down. Tool result: HELLO\n")
}
