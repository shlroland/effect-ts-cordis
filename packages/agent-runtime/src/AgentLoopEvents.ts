import type { Events } from "@etsc/core"
import type { Effect } from "effect"
import type { AgentLoopError } from "./AgentLoop.ts"
import type { Llm, LlmError, LlmRequest } from "./Llm.ts"
import type { Session, SessionError, TurnId } from "./Session.ts"

export type ModelRequestError = LlmError

export interface ModelStep {
  readonly session: Session
  readonly llm: typeof Llm.Service
  readonly request: LlmRequest
  /** Re-read the Session projection with the step's original system prompt and tool snapshot. */
  readonly refreshRequest: Effect.Effect<LlmRequest, SessionError>
}

export interface CompletedStep {
  readonly session: Session
  readonly turnId: TurnId
  readonly step: number
  readonly text: string
  readonly hasToolCalls: boolean
}

export type StepDecision = { readonly action: "continue" } | { readonly action: "end" }

export interface AgentLoopEvents {
  /** After commit, before steering. The first StepDecision wins. Return undefined to defer. */
  readonly "etsc/agent/finish-step": Events.EventSpec<CompletedStep, AgentLoopError | SessionError>
  /** Awaited in registration order before the first attempt of a logical step. */
  readonly "etsc/agent/pre-step": Events.EventSpec<ModelStep, AgentLoopError | SessionError>
  /** A listener may return "retry" to request one more attempt, or undefined to defer. */
  readonly "etsc/agent/request-error": Events.EventSpec<
    { readonly step: ModelStep; readonly error: ModelRequestError },
    AgentLoopError | SessionError
  >
}
