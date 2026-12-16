import { Plugin } from "@etsc/core"
import {
  HistorySegmentId,
  SessionId,
  type SessionLog,
  type SessionLogEntry,
  SessionPersistence,
  type SessionPersistenceError
} from "@etsc/session-persistence"
import * as Uuid from "@etsc/shared/Uuid"
import { Clock, Effect, Exit, Ref, Result, Schema, Scope, Semaphore, Stream, SubscriptionRef } from "effect"
import { CompactionCommit, compactionRecord, type CompactionSnapshot } from "./ContextCompaction.ts"
import { ModelLimitReason } from "./Llm.ts"
import { ProviderUsage } from "./ProviderUsage.ts"
import { readMessageRecord } from "./SessionHistory.ts"

export { HistorySegmentId } from "@etsc/session-persistence"

export const ToolResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("success"), value: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("failure"), message: Schema.String })
])
export type ToolResult = typeof ToolResultSchema.Type

const AssistantToolCall = Schema.Struct({ id: Schema.String, name: Schema.String, input: Schema.Json })
type AssistantToolCall = typeof AssistantToolCall.Type
export const AssistantContent = Schema.Array(Schema.Struct({
  type: Schema.Literals(["text", "reasoning"]),
  text: Schema.String
}))

export const TurnId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("TurnId"))
export type TurnId = typeof TurnId.Type

export const ContextMessage = Schema.Struct({
  kind: Schema.Literal("context"),
  source: Schema.NonEmptyString,
  text: Schema.NonEmptyString,
  delivery: Schema.optionalKey(Schema.Literal("once")),
  metadata: Schema.optionalKey(Schema.Json)
})
export type ContextMessage = typeof ContextMessage.Type
const ContextBatch = Schema.NonEmptyArray(ContextMessage)

export const TurnStatus = Schema.Literals(["completed", "failed", "interrupted"])
export const IncompleteReason = Schema.Union([ModelLimitReason, Schema.Literal("failed")])

const Event = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user"), text: Schema.String }),
  ContextMessage,
  Schema.Struct({ kind: Schema.Literal("context-batch"), messages: ContextBatch }),
  Schema.Struct({ kind: Schema.Literal("tool-call"), name: Schema.String, input: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("tool-queued"), ...AssistantToolCall.fields }),
  Schema.Struct({ kind: Schema.Literal("tool-started"), id: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("tool-result"),
    id: Schema.optionalKey(Schema.String),
    name: Schema.String,
    result: ToolResultSchema
  }),
  Schema.Struct({
    kind: Schema.Literal("assistant"),
    text: Schema.String,
    content: Schema.optionalKey(AssistantContent),
    usage: Schema.optionalKey(ProviderUsage),
    interrupted: Schema.optionalKey(Schema.Literal(true)),
    calls: Schema.optionalKey(Schema.Array(AssistantToolCall))
  }),
  Schema.Struct({
    kind: Schema.Literal("assistant-incomplete"),
    reason: IncompleteReason,
    text: Schema.String,
    content: AssistantContent
  }),
  Schema.Struct({ kind: Schema.Literal("turn-failed") }),
  Schema.Struct({ kind: Schema.Literal("turn-started"), turnId: TurnId }),
  Schema.Struct({
    kind: Schema.Literal("turn-ended"),
    turnId: TurnId,
    status: TurnStatus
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

export const SessionPosition = Schema.Struct({
  segmentId: HistorySegmentId,
  nextSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})
export type SessionPosition = typeof SessionPosition.Type

export interface PendingTool {
  readonly turnId: TurnId
  readonly step: number
  readonly callId: string
  readonly name: string
  readonly input: Schema.Json
  readonly status: "queued" | "started"
}

export interface SessionSnapshot {
  readonly position: SessionPosition
  readonly history: ReadonlyArray<SessionEvent>
  readonly pendingTools: ReadonlyArray<PendingTool>
  readonly activeStep: { readonly turnId: TurnId; readonly step: number } | undefined
}

type SegmentListener = (previous: HistorySegmentId, position: SessionPosition) => Effect.Effect<void>
type NotifyCommit = (position: SessionPosition) => Effect.Effect<void>

export interface Session {
  readonly id: string
  /** Native sessions notify after persistence while still holding the mutation permit. */
  readonly append: (event: SessionEvent, notify?: NotifyCommit) => Effect.Effect<void, SessionError>
  /** Absent on backends without native history segments. */
  readonly timeline?: {
    readonly segmentId?: Effect.Effect<HistorySegmentId>
    readonly snapshot: Effect.Effect<SessionSnapshot, SessionError>
    readonly onSegmentChange: (
      notify: SegmentListener
    ) => Effect.Effect<void, never, Scope.Scope>
  }
  /** Queue a notification for the next step of this live session. */
  readonly enqueueContext: (message: Omit<ContextMessage, "kind" | "delivery">) => Effect.Effect<void, SessionError>
  /** Commit one batch and acknowledge only the notifications included in it. */
  readonly commitContext: (
    messages: ReadonlyArray<ContextMessage>,
    options: { readonly drain: boolean }
  ) => Effect.Effect<ReadonlyArray<ContextMessage>, SessionError>
  readonly history: Effect.Effect<ReadonlyArray<SessionEvent>, SessionError>
  readonly contextHistory: Session["history"]
  /** Identifies a projected summary without parsing user text or reading the log twice. */
  readonly contextProjection?: Effect.Effect<{
    readonly history: ReadonlyArray<SessionEvent>
    readonly summary?: SessionEvent
    readonly resultSeqs?: ReadonlyMap<SessionEvent, number>
  }, SessionError>
  readonly commitCompaction?: (
    snapshot: CompactionSnapshot,
    entry: CompactionCommit
  ) => Effect.Effect<void, SessionError>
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

export const SessionManager = Plugin.service("@etsc/agent-runtime/SessionManager")<{
  readonly create: Effect.Effect<Session, SessionError>
  readonly resume: (id: string) => Effect.Effect<Session, SessionError>
  readonly get: (id: string) => Effect.Effect<Session | undefined, SessionError>
  readonly list: Effect.Effect<ReadonlyArray<Session>, SessionError>
}>()

export const nativeEventRecord = "plugin:etsc/session-event"

export const toolNotStarted = "Tool call did not start"
export const toolOutcomeUnknown =
  "Tool outcome unknown after interruption. Verify any external changes before retrying."

export function sessionView(
  session: Omit<Session, "history" | "contextHistory" | "enqueueContext" | "commitContext">
): Session {
  const pending = Ref.makeUnsafe<ReadonlyArray<ContextMessage>>([])
  const commits = Semaphore.makeUnsafe(1)
  const contextProjection = session.currentRecords.pipe(Effect.flatMap(projectContextHistory))
  return {
    ...session,
    enqueueContext: (message) =>
      Schema.decodeUnknownEffect(ContextMessage)({ ...message, kind: "context", delivery: "once" }).pipe(
        Effect.mapError(sessionError),
        Effect.flatMap((notice) => Ref.update(pending, (queued) => [...queued, structuredClone(notice)]))
      ),
    commitContext: (messages, { drain }) =>
      commits.withPermit(Effect.uninterruptible(Effect.gen(function*() {
        const queued = drain ? yield* Ref.get(pending) : []
        if (messages.length === 0 && queued.length === 0) return []
        const batch = yield* Schema.decodeUnknownEffect(ContextBatch)([...messages, ...queued]).pipe(
          Effect.mapError(sessionError)
        )
        yield* session.append(batch.length === 1 ? batch[0] : { kind: "context-batch", messages: batch })
        // Enqueues may continue during the write. Acknowledge only its original prefix.
        if (queued.length > 0) yield* Ref.update(pending, (current) => current.slice(queued.length))
        return batch
      }))),
    history: session.currentRecords.pipe(Effect.flatMap(projectSessionHistory)),
    contextProjection,
    contextHistory: contextProjection.pipe(Effect.map(({ history }) => history))
  }
}

export function projectSessionHistory(log: ReadonlyArray<SessionRecord>, previews?: ReadonlyMap<number, Schema.Json>) {
  return projectHistory(log, previews)
}

function projectHistory(
  log: ReadonlyArray<SessionRecord>,
  previews?: ReadonlyMap<number, Schema.Json>,
  resultSeqs?: Map<SessionEvent, number>
) {
  return Effect.try({
    try: () => {
      const history: Array<SessionEvent> = []
      const calls = new Map<string, AssistantToolCall>()
      const results: Array<Extract<SessionEvent, { kind: "tool-result" }>> = []
      const flush = (assistant?: Extract<SessionEvent, { kind: "assistant" }>) => {
        if (calls.size > 0) {
          history.push({ ...assistant, kind: "assistant", text: assistant?.text ?? "", calls: [...calls.values()] })
          history.push(...results)
          calls.clear()
          results.length = 0
        } else if (assistant !== undefined) {
          history.push(assistant)
        }
      }
      for (const record of log) {
        let event = record.type === nativeEventRecord
          ? Schema.decodeUnknownSync(Event)(record.data)
          : readMessageRecord(record)
        if (event === undefined || event.kind === "tool-started") continue
        if (record.type === nativeEventRecord && event.kind === "tool-result" && event.result.kind === "success") {
          const value = previews?.get(record.seq)
          if (value !== undefined) event = { ...event, result: { kind: "success", value } }
          resultSeqs?.set(event, record.seq)
        }
        if (event.kind === "context-batch") {
          flush()
          history.push(...event.messages)
        } else if (event.kind === "tool-queued") {
          const { id, name, input } = event
          calls.set(id, { id, name, input })
        } else if (event.kind === "tool-result" && event.id !== undefined && calls.has(event.id)) {
          results.push(event)
        } else if (event.kind === "assistant") {
          flush(event)
        } else {
          if (event.kind !== "tool-result") flush()
          if (event.kind === "turn-ended") {
            if (event.status !== "completed") history.push({ kind: "turn-failed" })
          } else if (event.kind !== "turn-started") {
            history.push(event)
          }
        }
      }
      flush()
      return history
    },
    catch: sessionError
  })
}

export const projectContextHistory = Effect.fnUntraced(function*(log: ReadonlyArray<SessionRecord>) {
  const resultSeqs = new Map<SessionEvent, number>()
  if (!log.some((record) => record.type === compactionRecord)) {
    return { history: yield* projectHistory(log, undefined, resultSeqs), resultSeqs }
  }
  let latest: CompactionCommit | undefined
  const settled = new Set<number>()
  let activeTurn: TurnId | undefined
  const pending = new Set<string>()
  for (const record of log) {
    if (record.type !== nativeEventRecord) continue
    const event = yield* Schema.decodeUnknownEffect(Event)(record.data).pipe(Effect.mapError(sessionError))
    if (event.kind === "turn-started") {
      if (activeTurn !== undefined) return yield* new SessionError({ message: "Overlapping Session turns" })
      activeTurn = event.turnId
      pending.clear()
    } else if (event.kind === "tool-queued") {
      pending.add(event.id)
    } else if (event.kind === "assistant") {
      for (const call of event.calls ?? []) pending.add(call.id)
    } else if (event.kind === "tool-result" && event.id !== undefined) {
      pending.delete(event.id)
    } else if (event.kind === "turn-ended") {
      if (activeTurn === event.turnId && pending.size === 0) settled.add(record.seq)
      activeTurn = undefined
    }
  }
  for (const record of log) {
    if (record.type !== compactionRecord) continue
    const entry = yield* Schema.decodeUnknownEffect(CompactionCommit)(record.data).pipe(Effect.mapError(sessionError))
    const boundary = log.find((candidate) => candidate.seq === entry.coversThrough)
    if (
      boundary === undefined || boundary.seq >= record.seq ||
      (latest !== undefined && entry.coversThrough <= latest.coversThrough)
    ) {
      return yield* new SessionError({ message: "Invalid compaction coverage" })
    }
    const event = yield* Schema.decodeUnknownEffect(Event)(boundary.data).pipe(Effect.mapError(sessionError))
    if (boundary.type !== nativeEventRecord || event.kind !== "turn-ended" || !settled.has(boundary.seq)) {
      return yield* new SessionError({ message: "Compaction must end at a settled turn" })
    }
    latest = entry
  }
  const history = yield* projectHistory(
    log.filter((record) => latest === undefined || record.seq > latest.coversThrough),
    undefined,
    resultSeqs
  )
  if (latest === undefined) return { history, resultSeqs }
  const summary: SessionEvent = { kind: "user", text: `<history-summary>\n${latest.summary}\n</history-summary>` }
  return { history: [summary, ...history], summary, resultSeqs }
})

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

function revertEntry(
  state: SessionState,
  turnId: TurnId,
  newSegmentId: HistorySegmentId
): Result.Result<Extract<SessionLogEntry, { kind: "segment" }>, SessionError> {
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
      return Result.succeed({
        kind: "segment",
        id: newSegmentId,
        base: { segmentId: state.currentSegmentId, beforeSeq: record.seq }
      })
    }
  }
  return Result.fail(new SessionError({ message: `Turn ${turnId} is not the latest settled turn` }))
}

function applyEntries(state: SessionState, entries: ReadonlyArray<SessionLogEntry>): SessionState {
  const segments = new Map(state.segments)
  let { currentSegmentId, nextSeq } = state
  let records: Array<SessionRecord> | undefined
  for (const entry of entries) {
    if (entry.kind === "segment") {
      if (segments.has(entry.id) || entry.base.segmentId !== currentSegmentId || entry.base.beforeSeq >= nextSeq) {
        throw new SessionError({ message: `Invalid history segment ${entry.id}` })
      }
      records = []
      segments.set(entry.id, { id: entry.id, base: entry.base, records })
      currentSegmentId = entry.id
    } else {
      if (entry.record.seq !== nextSeq) {
        throw new SessionError({ message: `Expected record ${nextSeq}, received ${entry.record.seq}` })
      }
      if (records === undefined) {
        const segment = segments.get(currentSegmentId)!
        records = [...segment.records]
        segments.set(currentSegmentId, { ...segment, records })
      }
      records.push(entry.record)
      nextSeq++
    }
  }
  return { currentSegmentId, segments, nextSeq }
}

function openStep(records: ReadonlyArray<SessionRecord>) {
  const pending = new Map<string, PendingTool>()
  let turnId: TurnId | undefined
  let step = 1
  for (const record of records) {
    if (record.type !== nativeEventRecord) continue
    const decoded = decodeSessionEvent(record.data)
    if (Result.isFailure(decoded)) throw sessionError(decoded.failure)
    const event = decoded.success
    if (event.kind === "turn-started") {
      turnId = event.turnId
      step = 1
      pending.clear()
    } else if (event.kind === "turn-ended" && event.turnId === turnId) {
      turnId = undefined
      pending.clear()
    } else if (turnId !== undefined) {
      if (event.kind === "tool-queued") {
        pending.set(event.id, {
          turnId,
          step,
          callId: event.id,
          name: event.name,
          input: event.input,
          status: "queued"
        })
      } else if (event.kind === "tool-started") {
        const call = pending.get(event.id)
        if (call !== undefined) pending.set(event.id, { ...call, status: "started" })
      } else if (event.kind === "assistant") {
        for (const { id, name, input } of event.calls ?? []) {
          pending.set(id, { turnId, step, callId: id, name, input, status: "started" })
        }
        step++
      } else if (event.kind === "assistant-incomplete") {
        step++
      } else if (event.kind === "tool-result" && event.id !== undefined) {
        pending.delete(event.id)
      }
    }
  }
  return { activeStep: turnId === undefined ? undefined : { turnId, step }, pendingTools: [...pending.values()] }
}

function interruptedTurnEvents(state: SessionState): ReadonlyArray<SessionEvent> {
  const { activeStep, pendingTools } = openStep(resolveRecords(state))
  if (!activeStep) return []
  const { turnId } = activeStep
  const events: Array<SessionEvent> = []
  for (const { callId: id, name, status } of pendingTools) {
    events.push({
      kind: "tool-result",
      id,
      name,
      result: {
        kind: "failure",
        message: status === "started" ? toolOutcomeUnknown : toolNotStarted
      }
    })
  }
  events.push({ kind: "turn-ended", turnId, status: "interrupted" })
  return events
}

const makeSession = Effect.fnUntraced(function*(log: SessionLog) {
  const { id, initialSegmentId } = log.header
  const entries = yield* log.read.pipe(Effect.mapError(sessionError))
  const initial = yield* Effect.try({
    try: () =>
      applyEntries({
        currentSegmentId: initialSegmentId,
        segments: new Map([[initialSegmentId, { id: initialSegmentId, base: null, records: [] }]]),
        nextSeq: 0
      }, entries),
    catch: sessionError
  })
  const interrupted = yield* Effect.try({ try: () => interruptedTurnEvents(initial), catch: sessionError })
  const time = yield* Clock.currentTimeMillis
  const recovery = interrupted.map((data, index): SessionLogEntry => ({
    kind: "record",
    record: { type: nativeEventRecord, seq: initial.nextSeq + index, time, data }
  }))
  yield* log.append(recovery).pipe(Effect.mapError(sessionError))
  const state = yield* SubscriptionRef.make<SessionState>(applyEntries(initial, recovery))
  const turns = yield* Semaphore.make(1)
  const mutations = yield* Semaphore.make(1)
  const snapshot = SubscriptionRef.get(state)
  const currentRecords = (state: SessionState) => structuredClone(resolveRecords(state))
  const records = snapshot.pipe(
    Effect.map(({ segments }) => structuredClone(Array.from(segments.values()).flatMap((segment) => segment.records)))
  )
  const position = (state: SessionState): SessionPosition =>
    Object.freeze({ segmentId: state.currentSegmentId, nextSeq: state.nextSeq })
  const listeners = new Set<SegmentListener>()
  const commit = Effect.fnUntraced(function*(before: SessionState, entry: SessionLogEntry, notify?: NotifyCommit) {
    const next = applyEntries(before, [entry])
    yield* log.append([entry]).pipe(Effect.mapError(sessionError))
    yield* SubscriptionRef.set(state, next)
    if (notify) yield* notify(position(next))
    if (entry.kind === "segment") {
      const changed = position(next)
      for (const listener of listeners) yield* listener(before.currentSegmentId, changed)
    }
  })
  const appendEvent = (type: string, data: Schema.Json, intent?: Schema.JsonObject, notify?: NotifyCommit) =>
    mutations.withPermit(Effect.uninterruptible(Effect.gen(function*() {
      if (type === compactionRecord) {
        return yield* new SessionError({ message: "Use commitCompaction to append a summary" })
      }
      const before = yield* snapshot
      const time = yield* Clock.currentTimeMillis
      const record = { ...structuredClone(intent), type, data: structuredClone(data), seq: before.nextSeq, time }
      yield* commit(before, { kind: "record", record }, notify)
    })))
  const revertBefore = Effect.fnUntraced(function*(turnId: TurnId) {
    const result = yield* turns.withPermitsIfAvailable(1)(
      mutations.withPermit(Effect.uninterruptible(Effect.gen(function*() {
        const before = yield* snapshot
        const entry = yield* Effect.fromResult(revertEntry(before, turnId, HistorySegmentId.make(yield* Uuid.v4)))
        yield* commit(before, entry)
      })))
    )
    if (result._tag === "None") return yield* new SessionError({ message: "Session has an active turn" })
  })
  return sessionView({
    id,
    records,
    currentRecords: snapshot.pipe(Effect.map(currentRecords)),
    historyState: snapshot.pipe(Effect.map((state) => structuredClone(state))),
    observeHistory: SubscriptionRef.changes(state).pipe(
      Stream.map(currentRecords),
      Stream.mapEffect((records) => projectSessionHistory(records))
    ),
    appendEvent,
    append: (event, notify) => appendEvent(nativeEventRecord, event, undefined, notify),
    timeline: {
      segmentId: snapshot.pipe(Effect.map((state) => state.currentSegmentId)),
      snapshot: snapshot.pipe(Effect.flatMap(Effect.fnUntraced(function*(state) {
        const log = currentRecords(state)
        const history = yield* projectSessionHistory(log)
        const running = yield* Effect.try({ try: () => openStep(log), catch: sessionError })
        return { position: position(state), history, ...running }
      }))),
      onSegmentChange: (notify) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            listeners.add(notify)
          }),
          () =>
            Effect.sync(() => {
              listeners.delete(notify)
            })
        )
    },
    turns,
    revertBefore,
    commitCompaction: (source, input) =>
      mutations.withPermit(Effect.uninterruptible(Effect.gen(function*() {
        const entry = yield* Schema.decodeUnknownEffect(CompactionCommit)(input).pipe(Effect.mapError(sessionError))
        const before = yield* snapshot
        if (source.sessionId !== id) {
          return yield* new SessionError({ message: "Compaction belongs to another Session" })
        }
        const visible = currentRecords(before)
        const existing = visible.find((record) =>
          record.type === compactionRecord &&
          Schema.is(CompactionCommit)(record.data) && record.data.operationId === entry.operationId
        )
        if (existing !== undefined) {
          const stored = yield* Schema.decodeUnknownEffect(CompactionCommit)(existing.data).pipe(
            Effect.mapError(sessionError)
          )
          if (JSON.stringify(stored) === JSON.stringify(entry)) return
          return yield* new SessionError({ message: "Compaction operation conflict" })
        }
        if (
          source.segmentId !== before.currentSegmentId || source.nextSeq !== before.nextSeq
        ) {
          return yield* new SessionError({ message: "Stale compaction snapshot" })
        }
        const time = yield* Clock.currentTimeMillis
        const record = { type: compactionRecord, seq: before.nextSeq, time, data: entry }
        yield* projectContextHistory([...visible, record])
        yield* commit(before, { kind: "record", record })
      })))
  })
})

export const nativeSessionManagerPlugin = () =>
  Plugin.effect(SessionManager, function*() {
    const persistence = yield* SessionPersistence
    const owner = yield* Effect.scope
    const sessions = new Map<string, Session>()
    const opening = yield* Semaphore.make(1)
    yield* Scope.addFinalizer(owner, Effect.sync(() => sessions.clear()))
    const load = Effect.fnUntraced(function*(log: Effect.Effect<SessionLog, SessionPersistenceError, Scope.Scope>) {
      if (owner.state._tag === "Closed") return yield* new SessionError({ message: "Session manager is closed" })
      const scope = yield* Scope.fork(owner)
      return yield* Effect.gen(function*() {
        const session = yield* makeSession(yield* log.pipe(Effect.mapError(sessionError)))
        if (scope.state._tag === "Closed") return yield* new SessionError({ message: "Session manager is closed" })
        sessions.set(session.id, session)
        return session
      }).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void),
        Effect.uninterruptible
      )
    })
    return {
      create: Effect.gen(function*() {
        return yield* load(persistence.create({
          kind: "session",
          version: 1,
          id: SessionId.make(yield* Uuid.v4),
          initialSegmentId: HistorySegmentId.make(yield* Uuid.v4)
        }))
      }),
      resume: (id) =>
        opening.withPermit(Effect.gen(function*() {
          const existing = sessions.get(id)
          if (existing !== undefined) return existing
          const sessionId = yield* Schema.decodeUnknownEffect(SessionId)(id).pipe(Effect.mapError(sessionError))
          return yield* load(persistence.open(sessionId))
        })),
      get: (id) => Effect.sync(() => sessions.get(id)),
      list: Effect.sync(() => Array.from(sessions.values()))
    }
  }).pipe(Plugin.requires(SessionPersistence))
