import { Plugin } from "@etsc/core"
import { EventFeed } from "@etsc/event"
import { Effect, Exit, Scope, Semaphore } from "effect"
import { AgentLoop, type RunTurnOptions } from "./AgentLoop.ts"
import { type AgentDriver, AgentError, makeAgentLoopDriver } from "./AgentLoopDriver.ts"
import type * as Model from "./Model.ts"
import type { RuntimeEvent } from "./RuntimeEvent.ts"
import { type Session, SessionManager } from "./Session.ts"

export { AgentError, type AgentState, type AgentSubmission } from "./AgentLoopDriver.ts"

const isScopeClosed = (scope: Scope.Scope): boolean => scope.state._tag === "Closed"

export type CreateAgentOptions = Pick<RunTurnOptions, "model" | "maxSteps" | "maxOutputTokens"> & {
  readonly sessionId?: Session["id"]
  /** Maximum buffered live events per subscriber. Defaults to 256. */
  readonly eventCapacity?: number
}

export interface Agent extends AgentDriver {
  readonly id: Session["id"]
  /** The model selection captured when the host created this agent. */
  readonly model: Model.Ref
  readonly session: Session
  readonly events: EventFeed.Subscriber<RuntimeEvent>
  readonly dispose: Effect.Effect<void>
}

export const Agents = Plugin.service("@etsc/agent-runtime/Agents")<{
  readonly create: (options: CreateAgentOptions) => Effect.Effect<
    Agent,
    AgentError | Effect.Error<typeof SessionManager.Service.create>,
    Scope.Scope
  >
  readonly get: (id: Agent["id"]) => Effect.Effect<Agent | undefined>
  readonly list: Effect.Effect<ReadonlyArray<Agent>>
}>()

export const agentsPlugin = () =>
  Plugin.effect(Agents, function*() {
    const sessions = yield* SessionManager
    const loop = yield* AgentLoop
    const pluginScope = yield* Effect.scope
    const agents = new Map<Agent["id"], Agent>()
    const creating = yield* Semaphore.make(1)

    return {
      create: (options) =>
        Effect.acquireRelease(
          creating.withPermit(Effect.gen(function*() {
            const owner = yield* Effect.scope
            if (isScopeClosed(owner) || isScopeClosed(pluginScope)) {
              return yield* new AgentError({ message: "Cannot create an agent in a closed scope" })
            }
            const { sessionId, eventCapacity = 256, model: selected, ...limits } = options
            const model = Object.freeze({ ...selected })
            if (!Number.isSafeInteger(eventCapacity) || eventCapacity < 1) {
              return yield* new AgentError({ message: "eventCapacity must be a positive safe integer" })
            }
            if (sessionId !== undefined && agents.has(sessionId)) {
              return yield* new AgentError({ message: `Session ${sessionId} already has an active agent` })
            }
            const session = yield* (sessionId === undefined ? sessions.create : sessions.resume(sessionId))
            const scope = yield* Scope.fork(pluginScope)
            yield* Scope.addFinalizer(scope, Effect.sync(() => agents.delete(session.id)))
            const feed = yield* EventFeed.make<RuntimeEvent>({ capacity: eventCapacity }).pipe(Scope.provide(scope))
            const publisher = { publish: feed.publish }
            if (session.timeline) {
              yield* session.timeline.onSegmentChange((previousSegmentId, position) =>
                feed.publish(
                  Object.freeze({ kind: "history-changed", sessionId: session.id, previousSegmentId, position })
                )
              ).pipe(Scope.provide(scope))
            }
            const driver = yield* makeAgentLoopDriver(
              scope,
              session.id,
              publisher,
              (turn) => loop.runTurn({ ...limits, model, session, publisher, ...turn })
            )
            const agent: Agent = {
              ...driver,
              id: session.id,
              model,
              session,
              events: Object.freeze({ open: feed.open, subscribe: feed.subscribe }),
              dispose: Scope.close(scope, Exit.void)
            }
            return yield* Effect.suspend(() => {
              if (isScopeClosed(scope)) {
                return new AgentError({ message: "Cannot create an agent in a closed scope" })
              }
              agents.set(agent.id, agent)
              return Effect.succeed(agent)
            })
          })),
          (agent) => agent.dispose
        ),
      get: (id) => Effect.sync(() => agents.get(id)),
      list: Effect.sync(() => [...agents.values()])
    }
  }).pipe(Plugin.requires([SessionManager, AgentLoop]))
