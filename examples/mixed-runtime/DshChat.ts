import { AgentRegistry } from "@deepseek-ai/dsh-agent"
import { createUserMessage } from "@deepseek-ai/dsh-llm"
import { extractTextContent } from "@deepseek-ai/dsh-llm/message"
import { SessionId } from "@deepseek-ai/dsh-session"
import { defineTool, ToolsService } from "@deepseek-ai/dsh-tools"
import { boot } from "@etsc/app-boot"
import { Cordis } from "@etsc/core"
import * as Uuid from "@etsc/shared/Uuid"
import { Config, Effect, Schema } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"
import { chatInTerminal, reportChatbotError } from "../chatbot/Terminal.ts"

class TurnError extends Schema.TaggedError<TurnError>()("TurnError", {
  message: Schema.String
}) {}

const turnError = (cause: unknown) => new TurnError({ message: cause instanceof Error ? cause.message : String(cause) })

const chat = Effect.scoped(Effect.gen(function*() {
  const model = yield* Config.String("DEEPSEEK_MODEL").pipe(Config.withDefault("deepseek-flash"))
  yield* Config.Redacted("DEEPSEEK_API_KEY")
  const { launched } = yield* boot({
    profileDir: join(import.meta.dir, "dsh-chat"),
    installAnchor: join(import.meta.dir, "package.json")
  })
  const ctx = yield* Cordis.Context.from(launched)
  const agents = ctx.get("agents")
  const tools = ctx.get("tools")
  assert(agents instanceof AgentRegistry)
  assert(tools instanceof ToolsService)
  tools.register(defineTool({
    name: "uppercase",
    description: "Convert text to uppercase",
    parameters: { text: { type: "string", required: true } },
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    execute: async ({ text }) => {
      const result = text.toUpperCase()
      if (process.stdin.isTTY && process.stdout.isTTY) process.stderr.write(`Tool> uppercase → ${result}\n`)
      return result
    }
  }))
  const sessionId = SessionId(yield* Uuid.v4)
  const { agent } = yield* Effect.acquireRelease(
    Effect.tryPromise(() => agents.create({ sessionId, agentOptions: { provider: "deepseek-official", model } })),
    (handle) => Effect.promise(() => handle.dispose())
  )
  yield* chatInTerminal(`DSH Chatbot · ${model}`, (text, onOutput) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const streamed = new Set<number>()
        return agent.ctx.on("agent/assistant-stream", ({ agent: subject, frame }) => {
          if (subject !== agent) return
          if (frame.type === "start") streamed.clear()
          if (frame.type !== "chunk") return
          const { chunk } = frame
          if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
            if (chunk.text !== "") streamed.add(chunk.index)
            onOutput({ type: chunk.type === "text-delta" ? "text" : "reasoning", text: chunk.text })
          } else if (chunk.type === "block-end" && !streamed.has(chunk.index)) {
            const { block } = chunk
            if (block.type === "text" || block.type === "reasoning") onOutput(block)
          }
        })
      }),
      () =>
        Effect.tryPromise({
          try: async () => {
            const start = agent.session.seq
            agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }))
            await agent.whenIdle()
            return agent.session.snapshotEvents(start)
          },
          catch: turnError
        }),
      (unsubscribe) => Effect.sync(unsubscribe)
    ).pipe(Effect.flatMap((events) => {
      const end = events.findLast((event) => event.type === "turn/end")
      const reason = end?.data.reason
      if (reason?.kind === "error") return new TurnError({ message: reason.error.message })
      if (reason?.kind !== "completed") return new TurnError({ message: `Turn ended: ${reason?.kind ?? "unknown"}` })
      const answer = events.findLast((event) => event.type === "assistant/message")
      const reply = answer === undefined ? "" : extractTextContent(answer.data.message.content)
      return reply === "" ? new TurnError({ message: "Model returned no text" }) : Effect.succeed(reply)
    })))
}))

await Effect.runPromise(chat).catch(reportChatbotError)
