import { Plugin } from "@etsc/core"
import { Effect, Option, Result, Schema, Semaphore, Stream, SubscriptionRef } from "effect"
import { randomUUID } from "node:crypto"
import { readMessageRecord } from "./SessionHistory.ts"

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
export const decodeSessionEvent = Schema.decodeUnknownResult(Event)

export interface SessionRecord<Data = Schema.Json> {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: Data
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

export const sessionError = (cause: unknown) =>
  new SessionError({ message: cause instanceof Error ? cause.message : String(cause) })

export interface Session {
  readonly id: string
  readonly append: (event: SessionEvent) => Effect.Effect<void, SessionError>
  readonly history: Effect.Effect<ReadonlyArray<SessionEvent>, SessionError>
  /** Current history followed by snapshots after records are committed or the active segment changes. */
  readonly observeHistory?: Stream.Stream<ReadonlyArray<SessionEvent>, SessionError>
  readonly appendEvent: (
    type: string,
    data: Schema.Json,
    intent?: Schema.JsonObject
  ) => Effect.Effect<void, SessionError>
  readonly records: Effect.Effect<ReadonlyArray<SessionRecord>, SessionError>
  readonly currentRecords: Session["records"]
  readonly historyState: Effect.Effect<SessionState, SessionError>
  readonly revertBefore: (turnId: TurnId) => Effect.Effect<void, SessionError>
  /** Create a continuation with a new session id before the latest settled turn. */
  readonly forkBefore?: (turnStartSeq: number) => Effect.Effect<Session, SessionError>
  readonly turns: Semaphore.Semaphore
}

export const Sessions = Plugin.service<{
  readonly open: Effect.Effect<Session, SessionError>
  readonly get: (id: string) => Effect.Effect<Session | undefined, SessionError>
  readonly list: Effect.Effect<ReadonlyArray<Session>, SessionError>
}>("@etsc/agent-runtime/Sessions")

export const nativeEventRecord = "plugin:etsc/session-event"

export function sessionView(
  session: Omit<Session, "history">
): Session {
  return {
    ...session,
    history: session.currentRecords.pipe(Effect.flatMap(projectHistory))
  }
}

function projectHistory(log: ReadonlyArray<SessionRecord>) {
  return Effect.try({
    try: () =>
      log.flatMap((record): ReadonlyArray<SessionEvent> => {
        const event = record.type === nativeEventRecord
          ? Schema.decodeUnknownSync(Event)(record.data)
          : readMessageRecord(record)
        if (event === undefined || event.kind === "turn-started") return []
        if (event.kind === "turn-ended") return event.status === "completed" ? [] : [{ kind: "turn-failed" }]
        return [event]
      }),
    catch: sessionError
  })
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
      const state = yield* SubscriptionRef.make<SessionState>({
        currentSegmentId: initialId,
        segments: new Map([[initialId, { id: initialId, base: null, records: [] }]]),
        nextSeq: 0
      })
      const turns = yield* Semaphore.make(1)
      const snapshot = SubscriptionRef.get(state)
      const currentRecords = (state: SessionState) => structuredClone(resolveRecords(state))
      const records = snapshot.pipe(
        Effect.map(({ segments }) =>
          structuredClone(Array.from(segments.values()).flatMap((segment) => segment.records))
        )
      )
      const appendEvent: Session["appendEvent"] = (type, data, intent) =>
        SubscriptionRef.update(state, (snapshot) => {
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
              const update = yield* SubscriptionRef.modifySome(state, (snapshot) => {
                const next = revertState(snapshot, turnId, newSegmentId)
                return [next, Result.isSuccess(next) ? Option.some(next.success) : Option.none()]
              })
              yield* Effect.fromResult(update)
            })
          )
          if (result._tag === "None") return yield* new SessionError({ message: "Session has an active turn" })
        })
      const session = sessionView({
        id,
        records,
        currentRecords: snapshot.pipe(Effect.map(currentRecords)),
        historyState: snapshot.pipe(Effect.map((snapshot) => structuredClone(snapshot))),
        observeHistory: SubscriptionRef.changes(state).pipe(
          Stream.map(currentRecords),
          Stream.mapEffect(projectHistory)
        ),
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

export const sessionsPlugin = () => nativeSessions
