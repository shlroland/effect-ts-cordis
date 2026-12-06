import { Plugin } from "@etsc/core"
import { Effect, Ref, Schema, Scope, Semaphore } from "effect"
import { randomUUID } from "node:crypto"

const Result = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("success"), value: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("failure"), message: Schema.String })
])
export type ToolResult = typeof Result.Type

const AssistantToolCall = Schema.Struct({ id: Schema.String, name: Schema.String, input: Schema.Json })

export const TurnId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("TurnId"))
export type TurnId = typeof TurnId.Type

const Event = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("tool-call"), name: Schema.String, input: Schema.Json }),
  Schema.Struct({
    kind: Schema.Literal("tool-result"),
    id: Schema.optionalKey(Schema.String),
    name: Schema.String,
    result: Result
  }),
  Schema.Struct({
    kind: Schema.Literal("assistant"),
    text: Schema.String,
    content: Schema.optionalKey(Schema.Array(Schema.Struct({
      type: Schema.Literals(["text", "reasoning"]),
      text: Schema.String
    }))),
    interrupted: Schema.optionalKey(Schema.Literal(true)),
    calls: Schema.optionalKey(Schema.Array(AssistantToolCall))
  }),
  Schema.Struct({ kind: Schema.Literal("turn-failed") }),
  Schema.Struct({ kind: Schema.Literal("turn-started"), turnId: TurnId }),
  Schema.Struct({
    kind: Schema.Literal("turn-ended"),
    turnId: TurnId,
    status: Schema.Literals(["completed", "failed", "interrupted"])
  })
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

const sessionError = (cause: unknown) =>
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

const nativeEventRecord = "plugin:etsc/session-event"

const MessageText = Schema.Struct({ content: Schema.Array(Schema.Json) })
const AssistantText = Schema.Struct({ message: MessageText })
const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })

function textFrom(message: typeof MessageText.Type): string {
  return message.content.flatMap((block) => {
    const text = Schema.decodeUnknownOption(TextBlock)(block)
    return text._tag === "Some" ? [text.value.text] : []
  }).join("")
}

function sessionView(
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
              case nativeEventRecord: {
                const event = Schema.decodeUnknownSync(Event)(record.data)
                if (event.kind === "turn-started") return []
                if (event.kind === "turn-ended") return event.status === "completed" ? [] : [{ kind: "turn-failed" }]
                return [event]
              }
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

const nativeSessions = Plugin.effect(Sessions, function*() {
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

export interface DshSession {
  readonly id: string
  readonly snapshotEvents: () => ReadonlyArray<SessionRecord>
  readonly append: (type: string, data: Schema.Json, intent?: Schema.JsonObject) => unknown
}

interface DshSessionStore {
  readonly prepare: () => DshSession
  readonly enter: (session: DshSession) => () => void
  readonly announce: (session: DshSession) => void
  readonly get: (id: string) => DshSession | undefined
  readonly list: () => ReadonlyArray<DshSession>
}

const DshSessionStore = Plugin.service<DshSessionStore>("sessions")

export interface DshSessionsOptions {
  readonly appendNativeRecord: (session: DshSession, type: typeof nativeEventRecord, event: SessionEvent) => void
  readonly createUserMessage: (text: string) => Schema.Json
}

/** With DSH options, provide Effect Sessions over the Cordis session store. */
export function sessionsPlugin(): typeof nativeSessions
export function sessionsPlugin(options: DshSessionsOptions): ReturnType<typeof cordisSessions>
export function sessionsPlugin(options?: DshSessionsOptions) {
  return options === undefined ? nativeSessions : cordisSessions(options)
}

function cordisSessions(options: DshSessionsOptions) {
  return Plugin.effect(Sessions, function*() {
    const store = yield* DshSessionStore
    const scope = yield* Effect.scope
    const views = new WeakMap<DshSession, Session>()
    function view(session: DshSession) {
      const cached = views.get(session)
      if (cached !== undefined) return cached
      const appendEvent: Session["appendEvent"] = (type, data, intent) =>
        Effect.try({
          try: () => {
            session.append(type, data, intent)
          },
          catch: sessionError
        })
      const records = Effect.try({ try: () => structuredClone(session.snapshotEvents()), catch: sessionError })
      const opened = sessionView(session.id, records, appendEvent, (event) =>
        Effect.try({
          try: () => {
            if (event.kind === "user") {
              session.append("user/message", options.createUserMessage(event.text), { surfaceOp: "append" })
            } else options.appendNativeRecord(session, nativeEventRecord, event)
          },
          catch: sessionError
        }))
      views.set(session, opened)
      return opened
    }
    const open = Effect.acquireRelease(
      Effect.try({
        try: () => {
          const session = store.prepare()
          const detach = store.enter(session)
          try {
            store.announce(session)
          } catch (cause) {
            detach()
            throw cause
          }
          return { session: view(session), detach }
        },
        catch: sessionError
      }),
      ({ detach }) => Effect.sync(detach)
    ).pipe(Effect.map(({ session }) => session), Scope.provide(scope))
    return {
      open,
      get: (id) =>
        Effect.try({
          try: () => {
            const session = store.get(id)
            return session === undefined ? undefined : view(session)
          },
          catch: sessionError
        }),
      list: Effect.try({ try: () => store.list().map(view), catch: sessionError })
    }
  }).pipe(Plugin.requires(DshSessionStore))
}
