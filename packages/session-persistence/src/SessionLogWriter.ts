import { Effect, Exit, Schema, Scope, Semaphore } from "effect"
import {
  type SessionId,
  type SessionLog,
  SessionLogEntry,
  type SessionLogHeader,
  SessionPersistenceError
} from "./SessionPersistence.ts"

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
