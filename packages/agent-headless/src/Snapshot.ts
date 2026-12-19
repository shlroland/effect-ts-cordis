import type { Agent, AgentError, AgentState, SessionError, SessionEvent, SessionSnapshot } from "@etsc/agent-runtime"
import { Effect } from "effect"

type History = (SessionSnapshot & { readonly recovery: "versioned" }) | {
  readonly recovery: "unversioned"
  readonly history: ReadonlyArray<SessionEvent>
  readonly position?: never
  readonly pendingTools?: never
  readonly activeStep?: never
}

export type AgentSnapshot = AgentState & History & {
  readonly sessionId: Agent["id"]
  readonly version: number
}

/** Driver and Session advance independently. Each read includes its own position. */
export const snapshot = Effect.fn("Headless.snapshot")(function*(
  agent: Agent
): Effect.fn.Return<AgentSnapshot, AgentError | SessionError> {
  const state = yield* agent.stateSnapshot
  const base = { sessionId: agent.id, ...state }
  if (!agent.session.timeline) {
    return { ...base, recovery: "unversioned", history: yield* agent.session.history }
  }
  return { ...base, recovery: "versioned", ...yield* agent.session.timeline.snapshot }
})
