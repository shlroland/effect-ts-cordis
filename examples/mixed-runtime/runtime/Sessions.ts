import { createUserMessage } from "@deepseek-ai/dsh-llm"
import {
  buildForkSeed,
  buildSessionHeader,
  checkSessionLog,
  type SessionEvent,
  SessionId,
  SessionLogOffset,
  SessionSeq
} from "@deepseek-ai/dsh-session"
import { ArraySessionData, SessionDataService } from "@deepseek-ai/dsh-session-data"
import { appendPluginRecord, Session, SessionStore } from "@deepseek-ai/dsh-session-store"
import { type SessionEvent as NativeSessionEvent, sessionManagerPlugin } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"

const SessionData = Plugin.service("sessionData")<SessionDataService>()

declare module "@deepseek-ai/dsh-session/types" {
  interface PluginRecordMap {
    "plugin:etsc/session-event": NativeSessionEvent
  }
}

export function prepareSession(
  store: SessionStore,
  service: unknown,
  fork?: { readonly seed: ReadonlyArray<SessionEvent>; readonly beforeSeq: number; readonly cwd: string | undefined }
) {
  if (!(service instanceof SessionDataService)) throw new TypeError("Expected a DSH SessionDataService")
  const id = SessionId(crypto.randomUUID())
  const header = buildSessionHeader(id, {
    ...(fork?.cwd === undefined ? {} : { cwd: fork.cwd }),
    isSeeded: fork !== undefined
  })
  const data = new ArraySessionData(
    checkSessionLog(
      id,
      header,
      fork?.seed,
      fork === undefined ? undefined : SessionLogOffset(fork.beforeSeq),
      "snapshot"
    ),
    service
  )
  return store.prepare(data, { mode: "create" })
}

export const sessions = sessionManagerPlugin({
  prepareSession: (store, service) => {
    if (!(store instanceof SessionStore)) throw new TypeError("Expected a DSH SessionStore")
    return prepareSession(store, service)
  },
  createUserMessage: (text) => createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }),
  appendNativeRecord: (session, type, event) => {
    if (!(session instanceof Session)) throw new TypeError("Expected a DSH Session")
    appendPluginRecord(session, type, event)
  },
  prepareFork: (store, source, beforeSeq, service) => {
    if (!(store instanceof SessionStore) || !(source instanceof Session)) {
      throw new TypeError("Expected a DSH Session and SessionStore")
    }
    const seed = beforeSeq === 0 ? [] : buildForkSeed(source.snapshotEvents(), SessionSeq(beforeSeq - 1))
    return prepareSession(store, service, { seed, beforeSeq, cwd: source.header.cwd })
  }
}).pipe(Plugin.requires(SessionData))
