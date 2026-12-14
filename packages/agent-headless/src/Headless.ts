import type { Agent, AgentError, RuntimeEvent, SessionError, SessionSnapshot } from "@etsc/agent-runtime"
import type { EventFeed } from "@etsc/event"
import { Effect, Exit, Scope, Stream } from "effect"
import { type Approvals, type ApprovalSource, watchApprovals } from "./Approvals.ts"
import { type AgentSnapshot, snapshot } from "./Snapshot.ts"

export type AgentEvent =
  | { readonly kind: "approvals-changed"; readonly sessionId: string }
  | Exclude<RuntimeEvent, { kind: "history-changed" }>
  | { readonly kind: "history-changed"; readonly sessionId: string; readonly snapshot: SessionSnapshot }

export interface AttachOptions {
  /** Opt in only for hosts trusted to display approval targets. */
  readonly approval?: ApprovalSource
  /** Include reasoning blocks in the initial history and the live stream. Defaults to false. */
  readonly includeReasoning?: boolean
}

export interface Connection {
  readonly approvals?: Approvals
  readonly initial: AgentSnapshot
  readonly events: Stream.Stream<AgentEvent, EventFeed.OverflowError | SessionError>
}

function withoutReasoning<A extends Pick<SessionSnapshot, "history">>(initial: A): A {
  return {
    ...initial,
    history: initial.history.map((entry) => {
      if ((entry.kind !== "assistant" && entry.kind !== "assistant-incomplete") || !entry.content) return entry
      return { ...entry, content: entry.content.filter((block) => block.type === "text") }
    })
  }
}

interface Cursor {
  readonly position: AgentSnapshot["position"]
  readonly activeStep: AgentSnapshot["activeStep"]
}

function cursor({ position, activeStep }: AgentSnapshot | SessionSnapshot): Cursor {
  return { position, activeStep }
}

function advance(current: Cursor, event: RuntimeEvent): Cursor | undefined {
  if (!("position" in event) || !event.position || !current.position) return current
  const { position } = event
  if (position.segmentId !== current.position.segmentId || position.nextSeq <= current.position.nextSeq) {
    return undefined
  }
  switch (event.kind) {
    case "turn-started":
      return { position, activeStep: { turnId: event.turnId, step: 1 } }
    case "turn-ended":
      return { position, activeStep: undefined }
    case "assistant-committed":
      return { position, activeStep: { turnId: event.turnId, step: event.step + 1 } }
    default:
      return { position, activeStep: current.activeStep }
  }
}

function follow(agent: Agent, initial: AgentSnapshot, includeReasoning: boolean) {
  const { version } = initial
  const start = cursor(initial)
  const timeline = agent.session.timeline
  return Stream.mapAccumEffect(
    () => start,
    (current, event: RuntimeEvent): Effect.Effect<readonly [Cursor, ReadonlyArray<AgentEvent>], SessionError> => {
      const skip = Effect.succeed([current, []] as const)
      if (event.kind === "state-changed" || event.kind === "input-claimed") {
        return event.version <= version ? skip : Effect.succeed([current, [event]])
      }
      if (event.kind === "history-changed") {
        if (!timeline || event.previousSegmentId !== current.position?.segmentId) return skip
        // A slow reader can cross several reverts. Replace the whole projection at the latest position.
        return Effect.map(timeline.snapshot, (latest) => [
          cursor(latest),
          [{
            kind: "history-changed",
            sessionId: event.sessionId,
            snapshot: includeReasoning ? latest : withoutReasoning(latest)
          }]
        ])
      }
      if (event.kind === "text-delta" || event.kind === "reasoning-delta") {
        if (!includeReasoning && event.kind === "reasoning-delta") return skip
        if (
          current.position && (current.activeStep?.turnId !== event.turnId || current.activeStep.step !== event.step)
        ) {
          return skip
        }
      }
      const next = advance(current, event)
      if (!next) return skip
      const visible = event.kind === "assistant-committed" && !includeReasoning
        ? { ...event, content: event.content.filter((block) => block.type === "text") }
        : event
      return Effect.succeed([next, [visible]])
    }
  )
}

/** Subscribe before reading history. The caller owns only this connection's subscription. */
export const attach = Effect.fn("Headless.attach")(function*(
  agent: Agent,
  { includeReasoning = false, approval }: AttachOptions = {}
): Effect.fn.Return<Connection, AgentError | SessionError | EventFeed.OverflowError, Scope.Scope> {
  const scope = yield* Scope.fork(yield* Effect.scope)
  return yield* Effect.gen(function*() {
    const subscription = yield* agent.events.open
    const watcher = approval ? yield* watchApprovals(agent, approval) : undefined
    const initial = yield* snapshot(agent)
    yield* subscription.check
    const events = subscription.events.pipe(follow(agent, initial, includeReasoning))
    return {
      initial: includeReasoning ? initial : withoutReasoning(initial),
      ...(watcher ? { approvals: watcher.approvals } : {}),
      events: watcher ? Stream.merge(events, watcher.changes, { haltStrategy: "left" }) : events
    }
  }).pipe(
    Scope.provide(scope),
    Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)
  )
})
