import { Plugin } from "@etsc/core"
import { type EventFeed, Events } from "@etsc/event"
import * as Uuid from "@etsc/shared/Uuid"
import { Cause, Context, Effect, Exit, Option, Result, Schema, Semaphore, Stream } from "effect"
import { Prompt } from "effect/ai"
import {
  AgentEvents,
  type ModelRequestError,
  type ModelStep,
  type RequestCapacityCheck,
  type StepDecision
} from "./AgentLoopEvents.ts"
import { type PromptSources, renderPrompt } from "./AgentPrompt.ts"
import * as ContextBudgets from "./ContextBudgets.ts"
import {
  ContextMessages,
  contextMessagesPlugin,
  type ContextPreparation,
  type PrepareContext
} from "./ContextMessages.ts"
import { Llm, LlmError, type LlmRequest, ModelLimitReason } from "./Llm.ts"
import type * as Model from "./Model.ts"
import { type ProviderUsage, providerUsage, requestPrefix } from "./ProviderUsage.ts"
import type { RuntimeEvent } from "./RuntimeEvent.ts"
import {
  type ContextMessage,
  type Session,
  type SessionError,
  type SessionEvent,
  toolNotStarted,
  toolOutcomeUnknown,
  TurnId
} from "./Session.ts"
import { SystemPrompt } from "./SystemPrompt.ts"
import { ToolError, Tools } from "./Tools.ts"
import { makeStepWriter, writeBoundary } from "./TurnWriter.ts"

export class AgentLoopError extends Schema.TaggedError<AgentLoopError>()("AgentLoopError", {
  message: Schema.String,
  reason: Schema.optionalKey(ModelLimitReason)
}) {}

const isStepDecision = Schema.is(Schema.Struct({ action: Schema.Literals(["continue", "end"]) }))

export interface RunTurnOptions {
  readonly model: Model.Ref
  /** Optional output token limit for each model request in this turn. */
  readonly maxOutputTokens?: number
  readonly session: Session
  readonly text: string
  /** Optional hard limit including the final text reply. Omit for unlimited steps. */
  readonly maxSteps?: number
  readonly turnId?: TurnId
  readonly publisher?: EventFeed.Publisher<RuntimeEvent>
  /** Claim inputs for the next model request. Close steering on a final reply when the inbox is empty. */
  readonly takeSteering?: (finishing: boolean) => Effect.Effect<ReadonlyArray<string>>
}

type AssistantEvent = Extract<SessionEvent, { kind: "assistant" }>
type ToolResultEvent = Extract<SessionEvent, { kind: "tool-result" }>
export type OutputDelta = NonNullable<AssistantEvent["content"]>[number]

function outputText(content: ReadonlyArray<OutputDelta>): string {
  return content.filter((part) => part.type === "text").map((part) => part.text).join("")
}

const TurnOutput = Context.Reference<((delta: OutputDelta) => void) | undefined>("@etsc/agent-runtime/TurnOutput", {
  defaultValue: () => undefined
})

/** Stream this turn's output to a handler while still returning the final reply. */
export const withOutput = (onOutput: (delta: OutputDelta) => void) => Effect.provideService(TurnOutput, onOutput)

type RunTurnError =
  | ModelRequestError
  | AgentLoopError
  | Effect.Error<ReturnType<typeof SystemPrompt.Service.assemble>>
  | Effect.Error<ReturnType<Session["append"]>>

export const AgentLoop = Plugin.service("@etsc/agent-runtime/AgentLoop")<{
  readonly runTurn: (options: RunTurnOptions) => Effect.Effect<string, RunTurnError>
}>()

export const agentLoopPlugin = () =>
  Plugin.effect(AgentLoop, function*() {
    const llm = yield* Llm
    const systemPrompt = yield* SystemPrompt
    const contextMessages = yield* ContextMessages
    const tools = yield* Tools
    const events = yield* Events.Events

    const runStep = Effect.fnUntraced(function*(
      { session, model: selection, maxSteps, maxOutputTokens, publisher }: RunTurnOptions,
      turnId: TurnId,
      step: number,
      inputs: ReadonlyArray<string>
    ) {
      const onOutput = yield* TurnOutput
      const write = makeStepWriter(session, publisher, turnId, step)
      const budget = yield* ContextBudgets.resolveStep(llm, { session, model: selection, maxOutputTokens })
      const model = budget?.model ?? selection
      const context = { sessionId: session.id, provider: model.providerId, model: model.id }
      const instructions = systemPrompt.render ?
        yield* systemPrompt.render(context) :
        { text: yield* systemPrompt.assemble(context), sections: [] }
      const stepTools = yield* tools.snapshot
      const segmentId = session.timeline?.segmentId ? yield* session.timeline.segmentId : undefined
      const prepareRequest = Effect.fnUntraced(function*(drain: boolean) {
        const projection = session.contextProjection ? yield* session.contextProjection : undefined
        const history = projection?.history ?? (yield* session.contextHistory)
        const context: PrepareContext = {
          sessionId: session.id,
          history,
          ...(budget === undefined ? {} : { budget: budget.view }),
          ...(drain ? { inputs } : {})
        }
        let plan: ContextPreparation
        if (contextMessages.preparePlan) {
          plan = yield* contextMessages.preparePlan(context)
        } else {
          const messages = yield* contextMessages.prepare(context)
          plan = { messages, required: messages }
        }
        const last = history.findLast((event) => event.kind === "assistant")
        const previousUsage = segmentId !== undefined && last?.usage && !last.interrupted
          ? { segmentId, usage: last.usage }
          : undefined
        const assemble =
          (committed: ReadonlyArray<ContextMessage>) => (previews?: ReadonlyMap<number, Schema.Json>) => {
            const entries = [...history, ...committed]
            const rendered = renderPrompt(entries, projection?.summary, projection?.resultSeqs, previews)
            const prompt = instructions.text === ""
              ? rendered.prompt
              : Prompt.prependSystem(rendered.prompt, instructions.text)
            const first = prompt.content[0]
            const sources: PromptSources = {
              parts: rendered.parts,
              resultSeqs: rendered.resultSeqs,
              ...(first?.role === "system" ? { system: { message: first, sections: instructions.sections } } : {})
            }
            const request: LlmRequest = {
              model,
              prompt,
              tools: stepTools.definitions,
              ...(budget === undefined ? {} : { expectedCatalog: budget.catalog }),
              ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
            }
            return { request, previousUsage, sources }
          }
        return { plan, assemble }
      })
      const buildRequest = Effect.fnUntraced(function*(drain: boolean) {
        const prepared = yield* prepareRequest(drain)
        return prepared.assemble(yield* session.commitContext(prepared.plan.messages, { drain }))
      })
      let assemble = yield* buildRequest(true)
      let previews: ReadonlyMap<number, Schema.Json> | undefined
      let current = assemble()
      let expectedCatalog: Model.Catalog | undefined = budget?.catalog
      const refresh = yield* Semaphore.make(1)
      const applyRefresh = (next: typeof assemble) => {
        assemble = next
        current = assemble(previews)
        return current.request
      }
      const modelStep: ModelStep = {
        session,
        llm,
        ...(budget === undefined ? {} : { budget }),
        pinCatalog: Effect.gen(function*() {
          const catalog = yield* llm.listModels(model.providerId, expectedCatalog)
          expectedCatalog = catalog
          return catalog
        }),
        get request() {
          return current.request
        },
        get sources() {
          return current.sources
        },
        get previousUsage() {
          return current.previousUsage
        },
        setToolResultPreviews: (next) =>
          refresh.withPermit(Effect.sync(() => {
            previews = new Map(next)
            current = assemble(previews)
            return current.request
          })),
        refreshRequest: refresh.withPermit(
          buildRequest(false).pipe(Effect.map(applyRefresh))
        ),
        refreshRequestChecked: (check: RequestCapacityCheck) =>
          refresh.withPermit(Effect.gen(function*() {
            const prepared = yield* prepareRequest(false)
            let messages = prepared.plan.messages
            const checkMessages = (candidate: ReadonlyArray<ContextMessage>) => {
              const request = prepared.assemble(candidate)(previews)
              return check(request.request, request.previousUsage)
            }
            if (!(yield* checkMessages(messages))) {
              const required = prepared.plan.required
              if (required.length === messages.length || !(yield* checkMessages(required))) return
              messages = required
            }
            const committed = yield* session.commitContext(messages, { drain: false })
            return applyRefresh(prepared.assemble(committed))
          }))
      }
      yield* events.serial(AgentEvents.PreStep, modelStep)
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
        yield* write.queued(id, name, Result.isSuccess(input) ? input.success : null).pipe(
          Effect.tap(() => Effect.sync(() => pending.set(id, call))),
          Effect.uninterruptible
        )
        const started = write.started(id, name).pipe(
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
                const executed = yield* restore(Effect.result(stepTools.execute(name, input.success, started, {
                  sessionId: session.id,
                  turnId,
                  step,
                  callId: id
                })))
                if (Result.isSuccess(executed)) {
                  result = { kind: "success", value: executed.success }
                } else if (executed.failure instanceof ToolError) {
                  result = { kind: "failure", message: executed.failure.message }
                } else {
                  return yield* executed.failure
                }
              }
              yield* write.result(id, name, result)
              pending.delete(id)
            })
          )
        )
      })

      const consume = Effect.gen(function*() {
        const attempt = current.request
        const prefix = segmentId === undefined ? undefined : yield* requestPrefix(attempt)
        let usage: ProviderUsage | undefined
        yield* llm.stream(expectedCatalog ? { ...attempt, expectedCatalog } : attempt).pipe(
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
                if (publisher) {
                  yield* publisher.publish(Object.freeze({
                    kind: part.type,
                    sessionId: session.id,
                    turnId,
                    step,
                    blockId: part.id,
                    text: part.delta
                  }))
                }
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
                if (segmentId !== undefined && prefix !== undefined) {
                  usage = providerUsage(segmentId, prefix, part.usage)
                }
                break
            }
          }))
        )
        return usage
      })
      const recoverableConsume = consume.pipe(Effect.catchTag(
        "LlmError",
        Effect.fnUntraced(function*(error) {
          if (blocks.size > 0 || calls.size > 0) return yield* error
          const action = yield* events.bail(AgentEvents.RequestError, { step: modelStep, error })
          if (Option.isNone(action) || action.value !== "retry") return yield* error
          pendingParams.clear()
          finished = false
          return yield* consume
        })
      ))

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
        const usage = yield* Effect.raceFirst(
          recoverableConsume.pipe(
            Effect.tap(() => finish),
            Effect.onError(() => batch.stop)
          ),
          batch.awaitFailure
        )
        const content = [...blocks.values()]
        const text = outputText(content)
        if (calls.size === 0 && text === "") {
          return yield* new AgentLoopError({ message: "Model returned no reply" })
        }
        yield* write.assistant({
          kind: "assistant",
          text,
          ...(content.length > 0 ? { content } : {}),
          ...(usage === undefined ? {} : { usage })
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              committed = true
            })
          ),
          Effect.uninterruptible
        )
        return { text, hasToolCalls: calls.size > 0 }
      }).pipe(Effect.onExit(Effect.fnUntraced(function*(exit) {
        if (Exit.isSuccess(exit) || committed) return
        yield* batch.stop
        for (const [id, { name, started }] of pending) {
          yield* write.result(id, name, { kind: "failure", message: started ? toolOutcomeUnknown : toolNotStarted })
        }
        const content = [...blocks.values()]
        if (content.length === 0) return
        const text = outputText(content)
        if (Cause.hasInterruptsOnly(exit.cause)) {
          yield* write.assistant({ kind: "assistant", text, content, interrupted: true })
        } else {
          const failure = Cause.findError(exit.cause)
          const reason = Result.isSuccess(failure) && failure.success instanceof LlmError
            ? failure.success.reason ?? "failed"
            : "failed"
          yield* write.assistant({ kind: "assistant-incomplete", reason, text, content })
        }
      })))
    })

    const runSteps = Effect.fnUntraced(function*(options: RunTurnOptions, turnId: TurnId) {
      const { session, takeSteering, maxSteps } = options
      let inputs: ReadonlyArray<string> = [options.text]
      for (let step = 1;; step++) {
        const { text, hasToolCalls } = yield* Effect.scoped(runStep(options, turnId, step, inputs))
        const result = yield* events.bail(AgentEvents.FinishStep, { session, turnId, step, text, hasToolCalls })
        const decision: StepDecision | undefined = Option.isSome(result) && isStepDecision(result.value)
          ? result.value
          : undefined
        if (decision?.action === "end" || step === maxSteps) return text
        const finishing = !hasToolCalls && decision?.action !== "continue"
        inputs = takeSteering !== undefined
          ? yield* takeSteering(finishing).pipe(
            Effect.tap((messages) =>
              Effect.forEach(messages, (text) => session.append({ kind: "user", text }), { discard: true })
            ),
            Effect.uninterruptible
          )
          : []
        if (finishing && inputs.length === 0) {
          return text
        }
      }
    })

    return {
      runTurn: (options) => {
        const { session, text, maxSteps, publisher } = options
        return session.turns.withPermit(Effect.gen(function*() {
          if (maxSteps !== undefined && (!Number.isSafeInteger(maxSteps) || maxSteps < 1)) {
            return yield* new AgentLoopError({ message: "maxSteps must be a positive safe integer" })
          }
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              const turnId = options.turnId ?? TurnId.make(yield* Uuid.v4)
              yield* writeBoundary(session, publisher, { kind: "turn-started", turnId })
              return yield* session.append({ kind: "user", text }).pipe(
                Effect.andThen(restore(runSteps(options, turnId))),
                Effect.onExit(Effect.fnUntraced(function*(exit) {
                  const status = Exit.isSuccess(exit)
                    ? "completed"
                    : Cause.hasInterruptsOnly(exit.cause)
                    ? "interrupted"
                    : "failed"
                  yield* writeBoundary(session, publisher, { kind: "turn-ended", turnId, status })
                }))
              )
            })
          )
        }))
      }
    }
  }).pipe(Plugin.requires([Llm, SystemPrompt, Tools, ContextMessages]), Plugin.provide(contextMessagesPlugin()))
