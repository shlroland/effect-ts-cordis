import { Plugin } from "@etsc/core"
import { Effect } from "effect"
import { makeSessionLog, makeWriterClaims } from "./SessionLogWriter.ts"
import {
  type SessionId,
  type SessionLogEntry,
  type SessionLogHeader,
  SessionPersistence,
  SessionPersistenceError
} from "./SessionPersistence.ts"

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
