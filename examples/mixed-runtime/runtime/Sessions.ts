import { createUserMessage } from "@deepseek-ai/dsh-llm"
import {
  appendPluginRecord,
  buildForkSeed,
  Session,
  SessionLogOffset,
  SessionSeq,
  SessionStore
} from "@deepseek-ai/dsh-session"
import { type SessionEvent as NativeSessionEvent, sessionManagerPlugin } from "@etsc/agent-runtime"

declare module "@deepseek-ai/dsh-session/types" {
  interface PluginRecordMap {
    "plugin:etsc/session-event": NativeSessionEvent
  }
}

export const sessions = sessionManagerPlugin({
  createUserMessage: (text) => createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }),
  appendNativeRecord: (session, type, event) => {
    if (!(session instanceof Session)) throw new TypeError("Expected a DSH Session")
    appendPluginRecord(session, type, event)
  },
  prepareFork: (store, source, beforeSeq) => {
    if (!(store instanceof SessionStore) || !(source instanceof Session)) {
      throw new TypeError("Expected a DSH Session and SessionStore")
    }
    const dshStore: SessionStore = store
    const dshSource: Session = source
    const { cwd } = dshSource.header
    return dshStore.prepare(undefined, {
      seed: beforeSeq === 0 ? [] : buildForkSeed(dshSource.snapshotEvents(), SessionSeq(beforeSeq - 1)),
      inheritedEventCount: SessionLogOffset(beforeSeq),
      meta: { ...(cwd === undefined ? {} : { cwd }), isSeeded: true }
    })
  }
})
