import { Plugin } from "@etsc/core"
import { Effect, type Schema, Scope } from "effect"
import {
  nativeEventRecord,
  type Session,
  sessionError,
  type SessionEvent,
  type SessionRecord,
  Sessions,
  sessionView
} from "./Session.ts"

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

/** Provide Effect Sessions over the Cordis session store in a mixed profile. */
export function dshSessionsPlugin(options: {
  readonly appendNativeRecord: (session: DshSession, type: typeof nativeEventRecord, event: SessionEvent) => void
  readonly createUserMessage: (text: string) => Schema.Json
}) {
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
