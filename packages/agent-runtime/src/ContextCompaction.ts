import { Context, type Effect, Schema } from "effect"
import type { LlmRequest } from "./Llm.ts"
import type { Session, SessionError, SessionState } from "./Session.ts"

export const compactionRecord = "plugin:etsc/context-compaction"
export const CompactionCommit = Schema.Struct({
  version: Schema.Literal(1),
  operationId: Schema.String.check(Schema.isUUID()),
  coversThrough: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  summary: Schema.String.check(Schema.isNonEmpty())
})
export type CompactionCommit = typeof CompactionCommit.Type
export interface CompactionSnapshot {
  readonly sessionId: string
  readonly segmentId: SessionState["currentSegmentId"]
  readonly nextSeq: number
}
export type CompactionOutcome =
  | { readonly kind: "committed"; readonly commit: CompactionCommit }
  | { readonly kind: "skipped"; readonly reason: "no-eligible-prefix" | "no-reduction" }

export interface AutomaticCompaction {
  readonly shouldCompact: (request: LlmRequest) => Effect.Effect<boolean, SessionError>
  readonly fits: (request: LlmRequest) => Effect.Effect<boolean, SessionError>
  readonly compact: (session: Session, request: LlmRequest) => Effect.Effect<CompactionOutcome, SessionError>
}

/** Only AgentLoop invokes this capability while holding the session's turn permit. */
export const AutomaticCompaction = Context.Reference<AutomaticCompaction | undefined>(
  "@etsc/agent-runtime/AutomaticCompaction",
  { defaultValue: () => undefined }
)
