import type { Events } from "@etsc/core"
import type { Effect } from "effect"
import type { AgentLoopError } from "./AgentLoop.ts"
import type { Llm, LlmRequest } from "./Llm.ts"
import type { Session, SessionError } from "./Session.ts"

export type ModelRequestError = AgentLoopError | Effect.Error<ReturnType<typeof Llm.Service.generate>>

export interface ModelStep {
  readonly session: Session
  readonly llm: typeof Llm.Service
  readonly request: LlmRequest
  /** Re-read the Session projection with the step's original system prompt and tool snapshot. */
  readonly refreshRequest: Effect.Effect<LlmRequest, SessionError>
}

export interface AgentLoopEvents {
  /** Awaited in registration order before the first attempt of a logical step. */
  readonly "etsc/agent/pre-step": Events.EventSpec<ModelStep, AgentLoopError | SessionError>
  /** A listener may return "retry" to request one more attempt, or undefined to defer. */
  readonly "etsc/agent/request-error": Events.EventSpec<
    { readonly step: ModelStep; readonly error: ModelRequestError },
    AgentLoopError | SessionError
  >
}
