import { Schema } from "effect"
import type { SessionState } from "./Session.ts"

export const compactionRecord = "plugin:etsc/context-compaction"
const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const fields = {
  operationId: Schema.String.check(Schema.isUUID()),
  coversThrough: Seq,
  summary: Schema.String.check(Schema.isNonEmpty())
}
export const CompactionCommit = Schema.Union([
  Schema.Struct({ version: Schema.Literal(1), ...fields }),
  Schema.Struct({
    version: Schema.Literal(2),
    ...fields,
    turnId: Schema.String.check(Schema.isUUID()),
    turnStartSeq: Seq,
    step: Schema.Int.check(Schema.isGreaterThan(0)),
    priorThrough: Schema.NullOr(Seq)
  })
])
export type CompactionCommit = typeof CompactionCommit.Type
export interface CompactionSnapshot {
  readonly sessionId: string
  readonly segmentId: SessionState["currentSegmentId"]
  readonly nextSeq: number
}
export type CompactionOutcome =
  | { readonly kind: "committed"; readonly commit: CompactionCommit }
  | { readonly kind: "skipped"; readonly reason: "no-eligible-prefix" | "no-reduction" }
