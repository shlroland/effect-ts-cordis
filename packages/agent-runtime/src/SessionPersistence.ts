import { Plugin } from "@etsc/core"
import { Effect, Exit, Schema, Scope, Semaphore } from "effect"

export const SessionId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const HistorySegmentId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("HistorySegmentId"))
export type HistorySegmentId = typeof HistorySegmentId.Type

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const HistoryBase = Schema.Struct({ segmentId: HistorySegmentId, beforeSeq: Seq })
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

export const SessionPersistence = Plugin.service<{
  readonly create: (header: SessionLogHeader) => Effect.Effect<SessionLog, SessionPersistenceError, Scope.Scope>
  readonly open: (id: SessionId) => Effect.Effect<SessionLog, SessionPersistenceError, Scope.Scope>
  readonly list: Effect.Effect<ReadonlyArray<SessionId>, SessionPersistenceError>
}>("@etsc/agent-runtime/SessionPersistence")

export function makeWriterClaims() {
  const owners = new Set<SessionId>()
  return <A>(id: SessionId, acquire: Effect.Effect<A, SessionPersistenceError, Scope.Scope>) =>
    Effect.uninterruptible(Effect.gen(function*() {
      const parent = yield* Effect.scope
      if (parent.state._tag === "Closed") {
        return yield* new SessionPersistenceError({ message: "Cannot open a session log in a closed scope" })
      }
      if (owners.has(id)) return yield* new SessionPersistenceError({ message: `Session ${id} already has a writer` })
      owners.add(id)
      const scope = yield* Scope.fork(parent)
      yield* Scope.addFinalizer(scope, Effect.sync(() => owners.delete(id)))
      return yield* acquire.pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)
      )
    }))
}

export const makeSessionLog = Effect.fnUntraced(function*(options: {
  readonly header: SessionLogHeader
  readonly entries: Array<SessionLogEntry>
  readonly write: SessionLog["append"]
  readonly sync: SessionLog["flush"]
}) {
  const { entries, header, sync, write } = options
  const scope = yield* Effect.scope
  const mutex = yield* Semaphore.make(1)
  const use = <A>(effect: Effect.Effect<A, SessionPersistenceError>) =>
    mutex.withPermit(Effect.suspend(() =>
      scope.state._tag === "Closed"
        ? new SessionPersistenceError({ message: `Session log ${header.id} is closed` })
        : Effect.uninterruptible(effect)
    ))
  yield* Scope.addFinalizer(scope, mutex.withPermit(Effect.void))
  return {
    header: structuredClone(header),
    read: use(Effect.sync(() => structuredClone(entries))),
    append: (batch) =>
      use(Effect.gen(function*() {
        if (batch.length === 0) return
        const snapshot = yield* Schema.decodeUnknownEffect(Schema.Array(SessionLogEntry))(batch).pipe(
          Effect.mapError((error) => new SessionPersistenceError({ message: error.message }))
        )
        yield* write(snapshot)
        for (const entry of snapshot) entries.push(entry)
      })),
    flush: use(sync)
  } satisfies SessionLog
})

export const memorySessionPersistencePlugin = () =>
  Plugin.effect(SessionPersistence, function*() {
    const logs = new Map<SessionId, { header: SessionLogHeader; entries: Array<SessionLogEntry> }>()
    const claim = makeWriterClaims()
    const handle = (log: { header: SessionLogHeader; entries: Array<SessionLogEntry> }) =>
      makeSessionLog({ ...log, write: () => Effect.void, sync: Effect.void })
    return SessionPersistence.of({
      create: (header) =>
        claim(
          header.id,
          Effect.gen(function*() {
            if (logs.has(header.id)) {
              return yield* new SessionPersistenceError({ message: `Session ${header.id} already exists` })
            }
            const log = { header: structuredClone(header), entries: [] }
            const writer = yield* handle(log)
            logs.set(header.id, log)
            return writer
          })
        ),
      open: (id) =>
        claim(
          id,
          Effect.gen(function*() {
            const log = logs.get(id)
            if (log === undefined) {
              return yield* new SessionPersistenceError({ message: `Session ${id} does not exist` })
            }
            return yield* handle(log)
          })
        ),
      list: Effect.sync(() => Array.from(logs.keys()))
    })
  })
