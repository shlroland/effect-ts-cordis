import type { Agent, AgentError, RuntimeEvent, SessionError } from "@etsc/agent-runtime"
import type { EventFeed } from "@etsc/event"
import { Effect, Exit, Scope, Stream } from "effect"
import { type AgentSnapshot, snapshot } from "./Snapshot.ts"

export type AgentEvent = Extract<RuntimeEvent, { kind: "text-delta" | "reasoning-delta" }>

export interface AttachOptions {
  /** Include reasoning blocks in the initial history and the live stream. Defaults to false. */
  readonly includeReasoning?: boolean
}

export interface Connection {
  readonly initial: AgentSnapshot
  readonly events: Stream.Stream<AgentEvent, EventFeed.OverflowError>
}

function withoutReasoning(initial: AgentSnapshot): AgentSnapshot {
  return {
    ...initial,
    history: initial.history.map((entry) => {
      if ((entry.kind !== "assistant" && entry.kind !== "assistant-incomplete") || !entry.content) return entry
      return { ...entry, content: entry.content.filter((block) => block.type === "text") }
    })
  }
}

/** Subscribe before reading history. The caller owns only this connection's subscription. */
export const attach = Effect.fn("Headless.attach")(function*(
  agent: Agent,
  { includeReasoning = false }: AttachOptions = {}
): Effect.fn.Return<Connection, AgentError | SessionError, Scope.Scope> {
  const scope = yield* Scope.fork(yield* Effect.scope)
  return yield* Effect.gen(function*() {
    const stream = yield* agent.events.subscribe
    const initial = yield* snapshot(agent)
    return {
      initial: includeReasoning ? initial : withoutReasoning(initial),
      events: Stream.filter(
        stream,
        (event): event is AgentEvent =>
          event.kind === "text-delta" || (includeReasoning && event.kind === "reasoning-delta")
      )
    }
  }).pipe(
    Scope.provide(scope),
    Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)
  )
})
