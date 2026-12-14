import type { EventFeed } from "@etsc/event"
import { Effect, type Schema, Semaphore } from "effect"
import type { RuntimeEvent } from "./RuntimeEvent.ts"
import type { Session, SessionEvent, ToolResult, TurnId } from "./Session.ts"

type Boundary = Extract<SessionEvent, { kind: "turn-started" | "turn-ended" }>
type Assistant = Extract<SessionEvent, { kind: "assistant" | "assistant-incomplete" }>

export function writeBoundary(
  session: Session,
  publisher: EventFeed.Publisher<RuntimeEvent> | undefined,
  record: Boundary
) {
  if (!publisher) return session.append(record)
  const sessionId = session.id
  return session.append(record).pipe(
    Effect.onError(() =>
      publisher.publish(Object.freeze({
        kind: "turn-error",
        sessionId,
        turnId: record.turnId,
        phase: record.kind === "turn-started" ? "start" : "end"
      }))
    ),
    Effect.andThen(() => publisher.publish(Object.freeze({ ...record, sessionId })))
  )
}

export function makeStepWriter(
  session: Session,
  publisher: EventFeed.Publisher<RuntimeEvent> | undefined,
  turnId: TurnId,
  step: number
) {
  const position = { sessionId: session.id, turnId, step }
  // Parallel tools may finish together. Keep each append and its notification in the same order on every backend.
  const writes = Semaphore.makeUnsafe(1)
  const commit = (record: SessionEvent, event: RuntimeEvent) => {
    if (!publisher) return session.append(record)
    return session.append(record).pipe(
      Effect.andThen(() => publisher.publish(Object.freeze(structuredClone(event)))),
      writes.withPermit
    )
  }
  return {
    queued: (id: string, name: string, input: Schema.Json) =>
      commit({ kind: "tool-queued", id, name, input }, { kind: "tool-queued", ...position, callId: id, name, input }),
    started: (id: string, name: string) =>
      commit({ kind: "tool-started", id }, { kind: "tool-started", ...position, callId: id, name }),
    result: (id: string, name: string, result: ToolResult) =>
      commit({ kind: "tool-result", id, name, result }, { kind: "tool-result", ...position, callId: id, name, result }),
    assistant: (record: Assistant) =>
      commit(record, {
        kind: "assistant-committed",
        ...position,
        text: record.text,
        content: record.content ?? [],
        ...(record.kind === "assistant-incomplete"
          ? { status: "incomplete", reason: record.reason }
          : { status: record.interrupted ? "interrupted" : "completed" })
      })
  }
}
