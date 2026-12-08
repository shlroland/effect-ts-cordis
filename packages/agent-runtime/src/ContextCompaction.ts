import { Schema } from "effect"
import type { SessionState } from "./Session.ts"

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
