import { Plugin } from "@etsc/core"
import { Cause, Context, Effect, Exit, Result, Schema, Stream } from "effect"
import { Prompt } from "effect/ai"
import { randomUUID } from "node:crypto"
import { Llm, type LlmRequest, type LlmResponse } from "./Llm.ts"
import { type Session, type SessionEvent, TurnId } from "./Session.ts"
import { SystemPrompt } from "./SystemPrompt.ts"
import { Tools } from "./Tools.ts"

export class AgentLoopError extends Schema.TaggedError<AgentLoopError>()("AgentLoopError", {
  message: Schema.String
}) {}

export interface RunTurnOptions extends Pick<LlmRequest, "provider" | "model"> {
  readonly session: Session
  readonly text: string
  readonly maxSteps?: number
  readonly turnId?: TurnId
  /** Claim inputs for the next model request. Close steering on a final reply when the inbox is empty. */
  readonly takeSteering?: (finishing: boolean) => Effect.Effect<ReadonlyArray<string>>
}

type AssistantEvent = Extract<SessionEvent, { kind: "assistant" }>
type ToolResultEvent = Extract<SessionEvent, { kind: "tool-result" }>
export type OutputDelta = NonNullable<AssistantEvent["content"]>[number]
const incompleteToolCall = "Tool call did not complete"

const TurnOutput = Context.Reference<((delta: OutputDelta) => void) | undefined>("@etsc/agent-runtime/TurnOutput", {
  defaultValue: () => undefined
})

/** Stream this turn's output to a handler while still returning the final reply. */
export const withOutput = (onOutput: (delta: OutputDelta) => void) => Effect.provideService(TurnOutput, onOutput)

function toPrompt(history: ReadonlyArray<SessionEvent>): Prompt.Prompt {
  const messages: Array<Prompt.Message> = []
  let assistant: AssistantEvent | undefined
  const results = new Map<string, ToolResultEvent>()

  function flushAssistant() {
    if (assistant === undefined) return
    const calls = assistant.calls ?? []
    const content: Array<Prompt.AssistantMessagePart> = []
    if (assistant.text.length > 0) content.push(Prompt.textPart({ text: assistant.text }))
    for (const { id, name, input } of calls) {
      content.push(Prompt.toolCallPart({ id, name, params: input, providerExecuted: false }))
    }
    if (content.length > 0) messages.push(Prompt.assistantMessage({ content }))
    if (calls.length > 0) {
      messages.push(Prompt.toolMessage({
        content: calls.map(({ id, name }) => {
          const event = results.get(id)
          const result = event?.name === name ? event.result : undefined
          return Prompt.toolResultPart({
            id,
            name,
            providerExecuted: false,
            isFailure: result?.kind !== "success",
            result: result?.kind === "success" ? result.value : result?.message ?? incompleteToolCall
          })
        })
      }))
    }
    assistant = undefined
    results.clear()
  }

  for (const event of history) {
    switch (event.kind) {
      case "user":
        flushAssistant()
        messages.push(Prompt.userMessage({ content: [Prompt.textPart({ text: event.text })] }))
        break
      case "assistant":
        flushAssistant()
        assistant = event
        break
      case "tool-result":
        if (event.id !== undefined) results.set(event.id, event)
        break
      case "turn-failed":
      case "turn-ended":
        flushAssistant()
        break
    }
  }
  flushAssistant()
  return Prompt.fromMessages(messages)
}

type RunTurnError =
  | AgentLoopError
  | Effect.Error<ReturnType<typeof Llm.Service.generate>>
  | Effect.Error<ReturnType<typeof SystemPrompt.Service.assemble>>
  | Effect.Error<ReturnType<Session["append"]>>

export const AgentLoop = Plugin.service<{
  readonly runTurn: (options: RunTurnOptions) => Effect.Effect<string, RunTurnError>
}>("@etsc/agent-runtime/AgentLoop")

export const agentLoopPlugin = () =>
  Plugin.effect(AgentLoop, [Llm, SystemPrompt, Tools], function*() {
    const llm = yield* Llm
    const systemPrompt = yield* SystemPrompt
    const tools = yield* Tools

    const runSteps = Effect.fnUntraced(function*(
      { session, provider, model, takeSteering }: RunTurnOptions,
      maxSteps: number,
      pendingTools: Map<string, string>
    ) {
      const onOutput = yield* TurnOutput
      for (let step = 1; step <= maxSteps; step++) {
        const instructions = yield* systemPrompt.assemble({ sessionId: session.id, provider, model })
        const prompt = toPrompt(yield* session.history)
        const available = yield* tools.list
        const request = {
          provider,
          model,
          prompt: instructions === "" ? prompt : Prompt.prependSystem(prompt, instructions),
          tools: available
        }

        const blocks = new Map<string, { type: OutputDelta["type"]; text: string }>()
        const outputText = () =>
          Array.from(blocks.values())
            .filter((block) => block.type === "text").map((block) => block.text).join("")
        const streamed = Effect.gen(function*() {
          const toolCalls: LlmResponse["toolCalls"] = []
          let finishReason: LlmResponse["finishReason"] = "unknown"
          yield* llm.stream(request).pipe(Stream.runForEach(Effect.fnUntraced(function*(part) {
            switch (part.type) {
              case "text-delta":
              case "reasoning-delta": {
                if (part.delta === "") break
                const type = part.type === "text-delta" ? "text" : "reasoning"
                const key = `${type}:${part.id}`
                const block = blocks.get(key) ?? { type, text: "" }
                block.text += part.delta
                blocks.set(key, block)
                onOutput?.({ type, text: part.delta })
                break
              }
              case "tool-call":
                toolCalls.push(part)
                break
              case "finish":
                finishReason = part.reason
                break
              case "error":
                return yield* new AgentLoopError({
                  message: part.error instanceof Error ? part.error.message : "Model stream reported an error"
                })
            }
          })))
          return { text: outputText(), toolCalls, finishReason }
        })
        let committed = false
        const commit = (event: AssistantEvent) =>
          session.append(event).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed = true
                for (const { id, name } of event.calls ?? []) pendingTools.set(id, name)
              })
            ),
            Effect.uninterruptible
          )
        const outcome = yield* Effect.gen(function*() {
          const response = yield* onOutput === undefined ? llm.generate(request) : streamed
          const calls = response.toolCalls.filter((call) => call.providerExecuted !== true)
          const finish = response.finishReason
          if (finish === "length" || finish === "error" || finish === "content-filter" || finish === "pause") {
            return yield* new AgentLoopError({ message: `Model stopped with finish reason: ${finish}` })
          }
          const assistant: AssistantEvent = {
            kind: "assistant",
            text: response.text,
            ...(blocks.size > 0 ? { content: [...blocks.values()] } : {})
          }
          if (calls.length === 0) {
            if (response.text === "") return yield* new AgentLoopError({ message: "Model returned no reply" })
            yield* commit(assistant)
            return { kind: "reply", text: response.text } as const
          }
          if (step === maxSteps) {
            return yield* new AgentLoopError({ message: `Turn reached its ${maxSteps}-step limit` })
          }
          if (new Set(calls.map(({ id }) => id)).size !== calls.length) {
            return yield* new AgentLoopError({ message: "Model returned duplicate tool call IDs in one step" })
          }
          const prepared = yield* Effect.forEach(calls, ({ id, name, params }) =>
            Effect.result(Schema.decodeUnknownEffect(Schema.Json)(params)).pipe(
              Effect.map((input) => ({ id, name, input }))
            ))
          yield* commit({
            ...assistant,
            calls: prepared.map(({ id, name, input }) => ({
              id,
              name,
              input: Result.isSuccess(input) ? input.success : null
            }))
          })
          return { kind: "tools", prepared } as const
        }).pipe(Effect.onExit((exit) =>
          Exit.hasInterrupts(exit) && !committed && blocks.size > 0
            ? session.append({
              kind: "assistant",
              text: outputText(),
              content: [...blocks.values()],
              interrupted: true
            })
            : Effect.void
        ))
        if (outcome.kind === "tools") {
          const advertised = new Set(available.map(({ name }) =>
            name
          ))
          yield* Effect.forEach(
            outcome.prepared,
            ({ id, name, input }) =>
              Effect.uninterruptibleMask((restore) =>
                Effect.gen(function*() {
                  let result: ToolResultEvent["result"]
                  if (Result.isFailure(input)) {
                    result = { kind: "failure", message: "Tool arguments must be JSON" }
                  } else if (!advertised.has(name)) {
                    result = { kind: "failure", message: `Tool was not offered to the model: ${name}` }
                  } else {
                    const executed = yield* restore(Effect.result(tools.execute(name, input.success)))
                    result = Result.isSuccess(executed)
                      ? { kind: "success", value: executed.success }
                      : { kind: "failure", message: executed.failure.message }
                  }
                  yield* session.append({ kind: "tool-result", id, name, result })
                  pendingTools.delete(id)
                })
              ),
            { discard: true }
          )
        }

        const finishing = outcome.kind === "reply"
        const steering = takeSteering !== undefined && step < maxSteps
          ? yield* takeSteering(finishing).pipe(
            Effect.tap((messages) =>
              Effect.forEach(messages, (text) => session.append({ kind: "user", text }), { discard: true })
            ),
            Effect.uninterruptible
          )
          : []
        if (finishing && steering.length === 0) return outcome.text
      }
      return yield* new AgentLoopError({ message: `Turn reached its ${maxSteps}-step limit` })
    })

    return {
      runTurn: (options) => {
        const { session, text } = options
        const maxSteps = options.maxSteps ?? 16
        return session.turns.withPermit(Effect.gen(function*() {
          if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
            return yield* new AgentLoopError({ message: "maxSteps must be a positive safe integer" })
          }
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              const turnId = options.turnId ?? TurnId.make(randomUUID())
              const pendingTools = new Map<string, string>()
              yield* session.append({ kind: "turn-started", turnId })
              return yield* session.append({ kind: "user", text }).pipe(
                Effect.andThen(restore(runSteps(options, maxSteps, pendingTools))),
                Effect.onExit(Effect.fnUntraced(function*(exit) {
                  for (const [id, name] of pendingTools) {
                    yield* session.append({
                      kind: "tool-result",
                      id,
                      name,
                      result: { kind: "failure", message: incompleteToolCall }
                    })
                  }
                  const status = Exit.isSuccess(exit)
                    ? "completed"
                    : Cause.hasInterruptsOnly(exit.cause)
                    ? "interrupted"
                    : "failed"
                  yield* session.append({ kind: "turn-ended", turnId, status })
                }))
              )
            })
          )
        }))
      }
    }
  })
