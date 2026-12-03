import { Plugin } from "@etsc/core"
import { Effect, Ref, Schema, Semaphore } from "effect"
import { randomUUID } from "node:crypto"

const Result = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("success"), value: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("failure"), message: Schema.String })
])
export type ToolResult = typeof Result.Type

const Event = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("tool-call"), name: Schema.String, input: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("tool-result"), name: Schema.String, result: Result }),
  Schema.Struct({ kind: Schema.Literal("assistant"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("turn-failed") })
])
export type SessionEvent = typeof Event.Type

export interface SessionRecord {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: Schema.Json
}

export class SessionError extends Schema.TaggedError<SessionError>()("SessionError", {
  message: Schema.String
}) {}

export const sessionError = (cause: unknown) =>
  new SessionError({ message: cause instanceof Error ? cause.message : String(cause) })

export interface Session {
  readonly id: string
  readonly append: (event: SessionEvent) => Effect.Effect<void, SessionError>
  readonly history: Effect.Effect<ReadonlyArray<SessionEvent>, SessionError>
  readonly appendEvent: (
    type: string,
    data: Schema.Json,
    intent?: Schema.JsonObject
  ) => Effect.Effect<void, SessionError>
  readonly records: Effect.Effect<ReadonlyArray<SessionRecord>, SessionError>
  readonly turns: Semaphore.Semaphore
}

export const Sessions = Plugin.service<{
  readonly open: Effect.Effect<Session, SessionError>
  readonly get: (id: string) => Effect.Effect<Session | undefined, SessionError>
  readonly list: Effect.Effect<ReadonlyArray<Session>, SessionError>
}>("@etsc/agent-runtime/Sessions")

export const nativeEventRecord = "plugin:etsc/session-event"

const MessageText = Schema.Struct({ content: Schema.Array(Schema.Json) })
const AssistantText = Schema.Struct({ message: MessageText })
const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })

function textFrom(message: typeof MessageText.Type): string {
  return message.content.flatMap((block) => {
    const text = Schema.decodeUnknownOption(TextBlock)(block)
    return text._tag === "Some" ? [text.value.text] : []
  }).join("")
}

export function sessionView(
  id: string,
  records: Session["records"],
  appendEvent: Session["appendEvent"],
  append: Session["append"]
): Session {
  return {
    id,
    append,
    appendEvent,
    records,
    turns: Semaphore.makeUnsafe(1),
    history: records.pipe(Effect.flatMap((log) =>
      Effect.try({
        try: () =>
          log.flatMap((record): ReadonlyArray<SessionEvent> => {
            switch (record.type) {
              case nativeEventRecord:
                return [Schema.decodeUnknownSync(Event)(record.data)]
              case "user/message":
                return [{ kind: "user", text: textFrom(Schema.decodeUnknownSync(MessageText)(record.data)) }]
              case "assistant/message":
                return [{
                  kind: "assistant",
                  text: textFrom(Schema.decodeUnknownSync(AssistantText)(record.data).message)
                }]
              default:
                return []
            }
          }),
        catch: sessionError
      })
    ))
  }
}

export const sessionsPlugin = Plugin.effect(Sessions, function*() {
  const sessions = new Map<string, Session>()
  return {
    open: Effect.gen(function*() {
      const id = randomUUID()
      const log = yield* Ref.make<ReadonlyArray<SessionRecord>>([])
      const records = Ref.get(log).pipe(Effect.map((events) => structuredClone(events)))
      const appendEvent: Session["appendEvent"] = (type, data, intent) =>
        Ref.update(log, (events) => {
          const event = {
            ...structuredClone(intent),
            type,
            data: structuredClone(data),
            seq: events.length,
            time: Date.now()
          }
          return [...events, event]
        })
      const session = sessionView(id, records, appendEvent, (event) => appendEvent(nativeEventRecord, event))
      sessions.set(id, session)
      return session
    }),
    get: (id) => Effect.sync(() => sessions.get(id)),
    list: Effect.sync(() => [...sessions.values()])
  }
})
