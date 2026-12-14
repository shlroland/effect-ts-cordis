import { type Agent, AgentError, type AgentState, type SessionError, type SessionEvent } from "@etsc/agent-runtime"
import { Effect, Option, Stream } from "effect"

export interface AgentSnapshot extends AgentState {
  readonly sessionId: Agent["id"]
  readonly history: ReadonlyArray<SessionEvent>
}

/** The driver publishes the turn and inbox together. Committed history is read separately. */
export const snapshot = Effect.fn("Headless.snapshot")(function*(
  agent: Agent
): Effect.fn.Return<AgentSnapshot, AgentError | SessionError> {
  const state = yield* Stream.runHead(agent.observeState)
  if (Option.isNone(state)) return yield* new AgentError({ message: `Agent ${agent.id} is closed` })
  const history = yield* agent.session.history
  return { sessionId: agent.id, ...state.value, history }
})
