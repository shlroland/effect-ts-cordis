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
import { ArraySessionData } from "@deepseek-ai/dsh-session-data"
import { appendPluginRecord, Session, SessionStore } from "@deepseek-ai/dsh-session-store"
import { type SessionEvent as NativeSessionEvent, sessionManagerPlugin } from "@etsc/agent-runtime"

declare module "@deepseek-ai/dsh-session/types" {
  interface PluginRecordMap {
    "plugin:etsc/session-event": NativeSessionEvent
  }
}

export function prepareSession(
  store: SessionStore,
  fork?: { readonly seed: ReadonlyArray<SessionEvent>; readonly beforeSeq: number; readonly cwd: string | undefined }
) {
  const id = SessionId(crypto.randomUUID())
  const header = buildSessionHeader(id, {
    ...(fork?.cwd === undefined ? {} : { cwd: fork.cwd }),
    isSeeded: fork !== undefined
  })
  const data = new ArraySessionData(checkSessionLog(
    id,
    header,
    fork?.seed,
    fork === undefined ? undefined : SessionLogOffset(fork.beforeSeq),
    "snapshot"
  ))
  return store.prepare(data, { mode: "create" })
}

export const sessions = sessionManagerPlugin({
  prepareSession: (store) => {
    if (!(store instanceof SessionStore)) throw new TypeError("Expected a DSH SessionStore")
    return prepareSession(store)
  },
  createUserMessage: (text) => createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }),
  appendNativeRecord: (session, type, event) => {
    if (!(session instanceof Session)) throw new TypeError("Expected a DSH Session")
    appendPluginRecord(session, type, event)
  },
  prepareFork: (store, source, beforeSeq) => {
    if (!(store instanceof SessionStore) || !(source instanceof Session)) {
      throw new TypeError("Expected a DSH Session and SessionStore")
    }
    const seed = beforeSeq === 0 ? [] : buildForkSeed(source.snapshotEvents(), SessionSeq(beforeSeq - 1))
    return prepareSession(store, { seed, beforeSeq, cwd: source.header.cwd })
  }
})
