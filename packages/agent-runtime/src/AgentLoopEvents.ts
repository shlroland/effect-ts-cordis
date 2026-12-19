import { Events } from "@etsc/event"
import type { Effect, Schema } from "effect"
import type { AgentLoopError } from "./AgentLoop.ts"
import type { PromptSources } from "./AgentPrompt.ts"
import type { StepBudget } from "./ContextBudgets.ts"
import type { Llm, LlmError, LlmRequest } from "./Llm.ts"
import type * as Model from "./Model.ts"
import type { ProviderUsage } from "./ProviderUsage.ts"
import type { HistorySegmentId, Session, SessionError, TurnId } from "./Session.ts"

export type ModelRequestError = LlmError

export interface UsageBaseline {
  readonly segmentId: HistorySegmentId
  readonly usage: ProviderUsage
}

export type RequestCapacityCheck = (
  request: LlmRequest,
  baseline: UsageBaseline | undefined
) => Effect.Effect<boolean, SessionError>

export interface ModelStep {
  readonly session: Session
  readonly llm: typeof Llm.Service
  readonly request: LlmRequest
  /** Shared by preparation, compaction and retries of this logical step. */
  readonly budget?: StepBudget
  /** Bind this step and its retry to the registration inspected by a hook. */
  readonly pinCatalog: Effect.Effect<Model.Catalog, LlmError>
  readonly sources?: PromptSources
  /** Replace only successful tool results by native record sequence for this step and its refreshes. */
  readonly setToolResultPreviews?: (previews: ReadonlyMap<number, Schema.Json>) => Effect.Effect<LlmRequest>
  /** Last assistant's report and the active segment for this projection. The prefix still needs validation. */
  readonly previousUsage?: UsageBaseline | undefined
  /** Re-read the Session projection with the step's original system prompt and tool snapshot. */
  readonly refreshRequest: Effect.Effect<LlmRequest, SessionError>
  /** Check prospective requests before committing refreshed context. Undefined means neither candidate fits. */
  readonly refreshRequestChecked?: (check: RequestCapacityCheck) => Effect.Effect<LlmRequest | undefined, SessionError>
}

export interface CompletedStep {
  readonly session: Session
  readonly turnId: TurnId
  readonly step: number
  readonly text: string
  readonly hasToolCalls: boolean
}

export type StepDecision = { readonly action: "continue" } | { readonly action: "end" }

export const AgentEvents = Events.group({
  /** After commit, before steering. The first StepDecision wins. Return undefined to defer. */
  FinishStep: Events.define<CompletedStep, AgentLoopError | SessionError>()("etsc/agent/finish-step"),
  /** Awaited in registration order before the first attempt of a logical step. */
  PreStep: Events.define<ModelStep, AgentLoopError | SessionError | LlmError>()("etsc/agent/pre-step"),
  /** A listener may return "retry" to request one more attempt, or undefined to defer. */
  RequestError: Events.define<
    { readonly step: ModelStep; readonly error: ModelRequestError },
    AgentLoopError | SessionError | LlmError
  >()("etsc/agent/request-error")
})

export interface AgentLoopEvents extends Events.ToEventMap<typeof AgentEvents> {}

declare module "@etsc/event/event-map" {
  interface EventMap extends AgentLoopEvents {}
}
