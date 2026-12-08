import { Plugin } from "@etsc/core"
import { Cause, Context, Effect, Exit, Result, Schema, Stream } from "effect"
import { AiError, Prompt } from "effect/ai"
import { randomUUID } from "node:crypto"
import { Llm, type LlmError, type LlmRequest } from "./Llm.ts"
import {
  ModelLimitReason,
  type Session,
  type SessionError,
  type SessionEvent,
  toolNotStarted,
  toolOutcomeUnknown,
  TurnId
} from "./Session.ts"
import { SystemPrompt } from "./SystemPrompt.ts"
import { ToolError, Tools } from "./Tools.ts"

export class AgentLoopError extends Schema.TaggedError<AgentLoopError>()("AgentLoopError", {
  message: Schema.String,
  reason: Schema.optionalKey(ModelLimitReason)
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
const ContextOverflowCode = Schema.Literal("context_length_exceeded")
const hasContextOverflowCode = Schema.is(Schema.Struct({ code: ContextOverflowCode }))
const hasContextOverflowMetadata = Schema.is(Schema.Struct({ errorCode: ContextOverflowCode }))

function isContextOverflow(error: unknown): boolean {
  return hasContextOverflowCode(error) || (
    AiError.isAiError(error) && error.reason._tag === "InvalidRequestError" &&
    Object.values(error.reason.metadata).some(hasContextOverflowMetadata)
  )
}

function normalizeModelError(error: AgentLoopError | LlmError | AiError.AiError) {
  return isContextOverflow(error) ? new AgentLoopError({ message: error.message, reason: "context-overflow" }) : error
}

function outputText(content: ReadonlyArray<OutputDelta>): string {
  return content.filter((part) => part.type === "text").map((part) => part.text).join("")
}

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
      case "assistant-incomplete":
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

    const runStep = Effect.fnUntraced(function*(
      { session, provider, model }: RunTurnOptions,
      step: number,
      maxSteps: number
    ) {
      const onOutput = yield* TurnOutput
      const instructions = yield* systemPrompt.assemble({ sessionId: session.id, provider, model })
      const prompt = toPrompt(yield* session.history)
      const stepTools = yield* tools.snapshot
      const request = {
        provider,
        model,
        prompt: instructions === "" ? prompt : Prompt.prependSystem(prompt, instructions),
        tools: stepTools.definitions
      }
      const batch = yield* stepTools.makeBatch<SessionError>()
      const pending = new Map<string, { name: string; started: boolean }>()
      const calls = new Set<string>()
      const pendingParams = new Set<string>()
      const blocks = new Map<string, { type: OutputDelta["type"]; text: string }>()
      let committed = false
      let finished = false

      const admit = Effect.fnUntraced(function*(id: string, name: string, params: unknown) {
        if (calls.has(id)) {
          return yield* new AgentLoopError({ message: "Model returned duplicate tool call IDs in one step" })
        }
        calls.add(id)
        if (step === maxSteps) return
        const input = yield* Effect.result(Schema.decodeUnknownEffect(Schema.Json)(params))
        const call = { name, started: false }
        yield* session.append({
          kind: "tool-queued",
          id,
          name,
          input: Result.isSuccess(input) ? input.success : null
        }).pipe(Effect.tap(() => Effect.sync(() => pending.set(id, call))), Effect.uninterruptible)
        const started = session.append({ kind: "tool-started", id }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              call.started = true
            })
          ),
          Effect.uninterruptible
        )
        yield* batch.enqueue(
          name,
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              let result: ToolResultEvent["result"]
              if (Result.isFailure(input)) {
                result = { kind: "failure", message: "Tool arguments must be JSON" }
              } else {
                const executed = yield* restore(Effect.result(stepTools.execute(name, input.success, started)))
                if (Result.isSuccess(executed)) {
                  result = { kind: "success", value: executed.success }
                } else if (executed.failure instanceof ToolError) {
                  result = { kind: "failure", message: executed.failure.message }
                } else {
                  return yield* executed.failure
                }
              }
              yield* session.append({ kind: "tool-result", id, name, result })
              pending.delete(id)
            })
          )
        )
      })

      const consume = llm.stream(request).pipe(
        Stream.mapError(normalizeModelError),
        Stream.runForEach(Effect.fnUntraced(function*(part) {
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
            case "tool-params-start":
              if (!part.providerExecuted) pendingParams.add(part.id)
              break
            case "tool-call":
              pendingParams.delete(part.id)
              if (!part.providerExecuted) yield* admit(part.id, part.name, part.params)
              break
            case "finish":
              finished = true
              if (
                part.reason === "length" || part.reason === "error" ||
                part.reason === "content-filter" || part.reason === "pause"
              ) {
                return yield* new AgentLoopError({
                  message: `Model stopped with finish reason: ${part.reason}`,
                  ...(part.reason === "length" ? { reason: "output-limit" } : {})
                })
              }
              break
            case "error":
              return yield* new AgentLoopError({
                message: part.error instanceof Error ? part.error.message : "Model stream reported an error",
                ...(isContextOverflow(part.error) ? { reason: "context-overflow" } : {})
              })
          }
        }))
      )

      const finish = Effect.gen(function*() {
        if (pendingParams.size > 0 || (!finished && calls.size > 0)) {
          return yield* new AgentLoopError({ message: "Model stream ended before completing its tool calls" })
        }
        if (calls.size > 0 && step === maxSteps) {
          return yield* new AgentLoopError({ message: `Turn reached its ${maxSteps}-step limit` })
        }
        yield* batch.join
      })
      return yield* Effect.gen(function*() {
        yield* Effect.raceFirst(
          consume.pipe(Effect.andThen(finish), Effect.onError(() => batch.stop)),
          batch.awaitFailure
        )
        const content = [...blocks.values()]
        const text = outputText(content)
        if (calls.size === 0 && text === "") {
          return yield* new AgentLoopError({ message: "Model returned no reply" })
        }
        yield* session.append({ kind: "assistant", text, ...(content.length > 0 ? { content } : {}) }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              committed = true
            })
          ),
          Effect.uninterruptible
        )
        return { text, finishing: calls.size === 0 }
      }).pipe(Effect.onExit(Effect.fnUntraced(function*(exit) {
        if (Exit.isSuccess(exit) || committed) return
        yield* batch.stop
        for (const [id, { name, started }] of pending) {
          yield* session.append({
            kind: "tool-result",
            id,
            name,
            result: { kind: "failure", message: started ? toolOutcomeUnknown : toolNotStarted }
          })
        }
        const content = [...blocks.values()]
        if (content.length === 0) return
        const text = outputText(content)
        if (Cause.hasInterruptsOnly(exit.cause)) {
          yield* session.append({ kind: "assistant", text, content, interrupted: true })
        } else {
          const failure = Cause.findError(exit.cause)
          const reason = Result.isSuccess(failure) && failure.success instanceof AgentLoopError
            ? failure.success.reason ?? "failed"
            : "failed"
          yield* session.append({ kind: "assistant-incomplete", reason, text, content })
        }
      })))
    })

    const runSteps = Effect.fnUntraced(function*(options: RunTurnOptions, maxSteps: number) {
      const { session, takeSteering } = options
      for (let step = 1; step <= maxSteps; step++) {
        const { finishing, text } = yield* Effect.scoped(runStep(options, step, maxSteps))
        const steering = takeSteering !== undefined && step < maxSteps
          ? yield* takeSteering(finishing).pipe(
            Effect.tap((messages) =>
              Effect.forEach(messages, (text) => session.append({ kind: "user", text }), { discard: true })
            ),
            Effect.uninterruptible
          )
          : []
        if (finishing && steering.length === 0) {
          return text
        }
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
              yield* session.append({ kind: "turn-started", turnId })
              return yield* session.append({ kind: "user", text }).pipe(
                Effect.andThen(restore(runSteps(options, maxSteps))),
                Effect.onExit(Effect.fnUntraced(function*(exit) {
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
