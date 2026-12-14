import { Schema } from "effect"
import { InboxTarget, PendingMessage } from "./Inbox.ts"
import {
  AssistantContent,
  HistorySegmentId,
  IncompleteReason,
  SessionPosition,
  ToolResultSchema,
  TurnId,
  TurnStatus
} from "./Session.ts"

const version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const position = Schema.optionalKey(SessionPosition)
const turn = { sessionId: Schema.String, turnId: TurnId }
const step = { ...turn, step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }
const delta = { ...step, blockId: Schema.String, text: Schema.NonEmptyString }
const tool = { ...step, position, callId: Schema.String, name: Schema.String }

const assistant = {
  kind: Schema.Literal("assistant-committed"),
  ...step,
  position,
  text: Schema.String,
  content: AssistantContent
}

/** Live notifications scoped to one Agent. Only committed records belong to session history. */
export const RuntimeEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("state-changed"),
    version,
    sessionId: Schema.String,
    activeTurn: Schema.UndefinedOr(TurnId),
    inbox: Schema.Array(PendingMessage)
  }),
  Schema.Struct({
    kind: Schema.Literal("input-claimed"),
    version,
    ...turn,
    submissionId: PendingMessage.fields.id,
    target: InboxTarget,
    text: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal("history-changed"),
    sessionId: Schema.String,
    previousSegmentId: HistorySegmentId,
    position: SessionPosition
  }),
  Schema.Struct({ kind: Schema.Literal("turn-started"), ...turn, position }),
  Schema.Struct({ kind: Schema.Literal("turn-ended"), ...turn, position, status: TurnStatus }),
  Schema.Struct({ kind: Schema.Literal("turn-error"), ...turn, phase: Schema.Literals(["start", "end"]) }),
  Schema.Struct({ kind: Schema.Literal("text-delta"), ...delta }),
  Schema.Struct({ kind: Schema.Literal("reasoning-delta"), ...delta }),
  Schema.Struct({ kind: Schema.Literal("tool-queued"), ...tool, input: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("tool-started"), ...tool }),
  Schema.Struct({ kind: Schema.Literal("tool-result"), ...tool, result: ToolResultSchema }),
  Schema.Struct({ ...assistant, status: Schema.Literals(["completed", "interrupted"]) }),
  Schema.Struct({ ...assistant, status: Schema.Literal("incomplete"), reason: IncompleteReason })
])
export type RuntimeEvent = typeof RuntimeEvent.Type
