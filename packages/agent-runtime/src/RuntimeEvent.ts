import { Schema } from "effect"
import { TurnId } from "./Session.ts"

const delta = {
  sessionId: Schema.String,
  turnId: TurnId,
  step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  blockId: Schema.String,
  text: Schema.NonEmptyString
}

/** Live output for one Agent. Deltas are never appended to the session log. */
export const RuntimeEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text-delta"), ...delta }),
  Schema.Struct({ kind: Schema.Literal("reasoning-delta"), ...delta })
])
export type RuntimeEvent = typeof RuntimeEvent.Type
