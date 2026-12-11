import { Plugin } from "@etsc/core"
import { type Effect, Schema, type Scope } from "effect"

export const SessionId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const HistorySegmentId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("HistorySegmentId"))
export type HistorySegmentId = typeof HistorySegmentId.Type

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const HistoryBase = Schema.Struct({ segmentId: HistorySegmentId, beforeSeq: Seq })
const StoredRecord = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, seq: Seq, time: Seq, data: Schema.Json }),
  [Schema.Record(Schema.String, Schema.Json)]
)

export const SessionLogHeader = Schema.Struct({
  kind: Schema.Literal("session"),
  version: Schema.Literal(1),
  id: SessionId,
  initialSegmentId: HistorySegmentId
})
export type SessionLogHeader = typeof SessionLogHeader.Type

export const SessionLogEntry = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("record"), record: StoredRecord }),
  Schema.Struct({ kind: Schema.Literal("segment"), id: HistorySegmentId, base: HistoryBase })
])
export type SessionLogEntry = typeof SessionLogEntry.Type

export class SessionPersistenceError extends Schema.TaggedError<SessionPersistenceError>()("SessionPersistenceError", {
  message: Schema.String
}) {}

export interface SessionLog {
  readonly header: SessionLogHeader
  readonly read: Effect.Effect<ReadonlyArray<SessionLogEntry>, SessionPersistenceError>
  readonly append: (entries: ReadonlyArray<SessionLogEntry>) => Effect.Effect<void, SessionPersistenceError>
  readonly flush: Effect.Effect<void, SessionPersistenceError>
}

export const SessionPersistence = Plugin.service("@etsc/agent-runtime/SessionPersistence")<{
  readonly create: (header: SessionLogHeader) => Effect.Effect<SessionLog, SessionPersistenceError, Scope.Scope>
  readonly open: (id: SessionId) => Effect.Effect<SessionLog, SessionPersistenceError, Scope.Scope>
  readonly list: Effect.Effect<ReadonlyArray<SessionId>, SessionPersistenceError>
}>()
