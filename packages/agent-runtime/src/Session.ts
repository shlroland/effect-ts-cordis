import { Plugin } from "@etsc/core"
import { Effect, Ref, Result, Schema, Scope, Semaphore } from "effect"
import { randomUUID } from "node:crypto"

const ToolResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("success"), value: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("failure"), message: Schema.String })
])
export type ToolResult = typeof ToolResultSchema.Type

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
    result: ToolResultSchema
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
const decodeSessionEvent = Schema.decodeUnknownResult(Event)

export interface SessionRecord {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: Schema.Json
}

export const HistorySegmentId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("HistorySegmentId"))
export type HistorySegmentId = typeof HistorySegmentId.Type

export interface HistorySegment {
  readonly id: HistorySegmentId
  readonly base: { readonly segmentId: HistorySegmentId; readonly beforeSeq: number } | null
  readonly records: ReadonlyArray<SessionRecord>
}

export interface SessionState {
  readonly currentSegmentId: HistorySegmentId
  readonly segments: ReadonlyMap<HistorySegmentId, HistorySegment>
  readonly nextSeq: number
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
  readonly currentRecords: Session["records"]
  readonly historyState: Effect.Effect<SessionState, SessionError>
  readonly revertBefore: (turnId: TurnId) => Effect.Effect<void, SessionError>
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
  session: Omit<Session, "history">
): Session {
  return {
    ...session,
    history: session.currentRecords.pipe(Effect.flatMap((log) =>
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

function resolveRecords(state: SessionState): ReadonlyArray<SessionRecord> {
  const prefixes: Array<ReadonlyArray<SessionRecord>> = []
  let segment = state.segments.get(state.currentSegmentId)!
  let beforeSeq = state.nextSeq
  while (true) {
    prefixes.push(segment.records.filter((record) => record.seq < beforeSeq))
    if (segment.base === null) break
    // Each inherited prefix must also satisfy the cutoffs from newer segments.
    beforeSeq = Math.min(beforeSeq, segment.base.beforeSeq)
    segment = state.segments.get(segment.base.segmentId)!
  }
  return prefixes.reverse().flat()
}

function revertState(
  state: SessionState,
  turnId: TurnId,
  newSegmentId: HistorySegmentId
): Result.Result<SessionState, SessionError> {
  let settled = false
  for (const record of resolveRecords(state).toReversed()) {
    if (record.type !== nativeEventRecord) continue
    const decoded = decodeSessionEvent(record.data)
    if (Result.isFailure(decoded)) return Result.fail(sessionError(decoded.failure))
    const event = decoded.success
    if (event.kind === "turn-ended") {
      if (settled || event.turnId !== turnId) break
      settled = true
    }
    if (event.kind === "turn-started") {
      if (!settled || event.turnId !== turnId) break
      const segments = new Map(state.segments)
      segments.set(newSegmentId, {
        id: newSegmentId,
        base: { segmentId: state.currentSegmentId, beforeSeq: record.seq },
        records: []
      })
      return Result.succeed({ ...state, currentSegmentId: newSegmentId, segments })
    }
  }
  return Result.fail(new SessionError({ message: `Turn ${turnId} is not the latest settled turn` }))
}

const nativeSessions = Plugin.effect(Sessions, function*() {
  const sessions = new Map<string, Session>()
  return {
    open: Effect.gen(function*() {
      const id = randomUUID()
      const initialId = HistorySegmentId.make(randomUUID())
      const state = yield* Ref.make<SessionState>({
        currentSegmentId: initialId,
        segments: new Map([[initialId, { id: initialId, base: null, records: [] }]]),
        nextSeq: 0
      })
      const turns = yield* Semaphore.make(1)
      const records = Ref.get(state).pipe(
        Effect.map(({ segments }) =>
          structuredClone(Array.from(segments.values()).flatMap((segment) => segment.records))
        )
      )
      const appendEvent: Session["appendEvent"] = (type, data, intent) =>
        Ref.update(state, (snapshot) => {
          const event = {
            ...structuredClone(intent),
            type,
            data: structuredClone(data),
            seq: snapshot.nextSeq,
            time: Date.now()
          }
          const segment = snapshot.segments.get(snapshot.currentSegmentId)!
          const segments = new Map(snapshot.segments)
          segments.set(segment.id, { ...segment, records: [...segment.records, event] })
          return { ...snapshot, segments, nextSeq: snapshot.nextSeq + 1 }
        })
      const revertBefore = (turnId: TurnId) =>
        Effect.gen(function*() {
          const result = yield* turns.withPermitsIfAvailable(1)(
            Effect.gen(function*() {
              const newSegmentId = yield* Effect.sync(() => HistorySegmentId.make(randomUUID()))
              const update = yield* Ref.modify(state, (snapshot) => {
                const next = revertState(snapshot, turnId, newSegmentId)
                return [next, Result.isSuccess(next) ? next.success : snapshot]
              })
              yield* Effect.fromResult(update)
            })
          )
          if (result._tag === "None") return yield* new SessionError({ message: "Session has an active turn" })
        })
      const session = sessionView({
        id,
        records,
        currentRecords: Ref.get(state).pipe(Effect.map((snapshot) => structuredClone(resolveRecords(snapshot)))),
        historyState: Ref.get(state).pipe(Effect.map((snapshot) => structuredClone(snapshot))),
        appendEvent,
        append: (event) => appendEvent(nativeEventRecord, event),
        turns,
        revertBefore
      })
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
      const opened = sessionView({
        id: session.id,
        records,
        currentRecords: records,
        historyState: Effect.fail(new SessionError({ message: "DSH session history segments are unavailable" })),
        revertBefore: () => Effect.fail(new SessionError({ message: "DSH session history revert is unavailable" })),
        turns: Semaphore.makeUnsafe(1),
        appendEvent,
        append: (event) =>
          Effect.try({
            try: () => {
              if (event.kind === "user") {
                session.append("user/message", options.createUserMessage(event.text), { surfaceOp: "append" })
              } else options.appendNativeRecord(session, nativeEventRecord, event)
            },
            catch: sessionError
          })
      })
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
