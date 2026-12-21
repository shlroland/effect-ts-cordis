import { AgentRegistry } from "@deepseek-ai/dsh-agent"
import {
  createUserMessage,
  type GenerateOptions,
  LlmAdapter,
  LlmRuntime,
  type StreamChunk,
  ToolCallId
} from "@deepseek-ai/dsh-llm"
import { SessionId } from "@deepseek-ai/dsh-session"
import { SessionStore } from "@deepseek-ai/dsh-session-store"
import { defineTool, ToolsService } from "@deepseek-ai/dsh-tools"
import { SessionManager } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Cordis, Instance, Registry } from "@etsc/core"
import { Effect, Schedule } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"
import { sessions as sessionBridge } from "./runtime/Sessions.ts"

const callId = ToolCallId("uppercase-1")

class ExampleAdapter extends LlmAdapter {
  readonly requests: Array<GenerateOptions> = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.requests.length === 2) {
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
    if (this.requests.length === 3) {
      assert.equal(result?.content.find((block) => block.type === "text")?.text, "HELLO")
    }
    const text = this.requests.length === 1 ? "Kept reply" : this.requests.length === 3 ? "HELLO" : "Replacement reply"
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
    const agents = ctx.get("agents")
    const llm = ctx.get("llm")
    const sessions = ctx.get("sessions")
    const tools = ctx.get("tools")
    assert(agents instanceof AgentRegistry)
    assert(llm instanceof LlmRuntime)
    assert(sessions instanceof SessionStore)
    assert(tools instanceof ToolsService)
    yield* Instance.use(sessionBridge, {
      name: "etsc-sessions",
      parent: launched.root,
      settings: launched.mountSettings,
      events: launched.events
    }).pipe(Effect.provideService(Registry.Registry, launched.registry))
    const etscSessions = yield* launched.registry.get(SessionManager).pipe(
      Effect.retry(Schedule.spaced("5 millis")),
      Effect.timeout("2 seconds")
    )

    const adapter = new ExampleAdapter()
    llm.registerAdapter(["example"], adapter)
    tools.register(defineTool({
      name: "uppercase",
      description: "Convert text to uppercase",
      parameters: { text: { type: "string", required: true } },
      output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
      execute: async ({ text }) => text.toUpperCase()
    }))
    const { agent } = yield* Effect.acquireRelease(
      Effect.tryPromise(() =>
        agents.create({
          sessionId: SessionId("example"),
          agentOptions: { provider: "example", model: "example" }
        })
      ),
      (handle) => Effect.promise(() => handle.dispose())
    )
    assert.equal(sessions.get(agent.session.id), agent.session)

    const userMessage = (text: string) =>
      createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } })
    agent.followup(userMessage("Keep this turn"))
    yield* Effect.promise(() => agent.whenIdle()).pipe(Effect.timeout("5 seconds"))
    const replaced = userMessage("Uppercase hello")
    agent.followup(replaced)
    yield* Effect.promise(() => agent.whenIdle()).pipe(Effect.timeout("5 seconds"))
    const events = agent.session.snapshotEvents()
    const toolResult = events.find((event) => event.type === "tool/result")
    assert.equal(toolResult?.data.message.toolCallId, callId)
    assert.equal(toolResult?.data.message.isError, false)
    const answer = events.findLast((event) => event.type === "assistant/message")
    assert.deepEqual(answer?.data.message.content, [{ type: "text", text: "HELLO" }])
    assert.equal(adapter.requests.length, 3)
    assert.equal(events.at(-1)?.type, "turn/end")

    const source = yield* etscSessions.get(agent.session.id)
    assert(source?.forkBefore)
    assert.deepEqual(yield* source.records, events)
    const start = events.findLast((event) => event.type === "turn/start")
    assert(start)
    const fork = yield* source.forkBefore(start.seq)
    const forkSession = sessions.get(SessionId(fork.id))
    assert(forkSession)
    assert.deepEqual(yield* fork.records, forkSession.snapshotEvents())

    const continuation = yield* Effect.acquireRelease(
      Effect.tryPromise(() =>
        agents.create({
          sessionId: SessionId("example-continuation"),
          seed: forkSession.snapshotEvents(),
          inheritedEventCount: forkSession.inheritedEventCount,
          meta: { isSeeded: true },
          agentOptions: { provider: "example", model: "example" },
          setup: (_ctx, agent) => {
            assert(agent.inbox.remove(replaced.id))
          }
        })
      ),
      (handle) => Effect.promise(() => handle.dispose())
    )
    continuation.agent.followup(userMessage("Replace that turn"))
    yield* Effect.promise(() => continuation.agent.whenIdle()).pipe(Effect.timeout("5 seconds"))

    assert.equal(adapter.requests.length, 4)
    const request = adapter.requests.at(-1)
    assert(request)
    assert.deepEqual(
      request.messages.flatMap(({ role, content }) =>
        role === "system" ? [] : [[role, content.map((block) => block.type === "text" ? block.text : block.type)]]
      ),
      [
        ["user", ["Keep this turn"]],
        ["assistant", ["Kept reply"]],
        ["user", ["Replace that turn"]]
      ]
    )
    const continued = yield* etscSessions.get(continuation.agent.session.id)
    assert(continued)
    assert.deepEqual((yield* continued.history).at(-1), { kind: "assistant", text: "Replacement reply" })
    assert.deepEqual(yield* source.records, events)
  })))

if (import.meta.main) {
  await verifyDshRuntime()
  process.stdout.write("DSH AgentLoop completed a tool turn and continued from the ETSC session fork.\n")
}
