import { Plugin } from "@etsc/core"
import { Effect, Exit, Scope, Semaphore } from "effect"
import { AgentLoop, type RunTurnOptions } from "./AgentLoop.ts"
import { type AgentDriver, AgentError, makeAgentLoopDriver } from "./AgentLoopDriver.ts"
import { type Session, SessionManager } from "./Session.ts"

export { AgentError, type AgentState, type AgentSubmission } from "./AgentLoopDriver.ts"

const isScopeClosed = (scope: Scope.Scope): boolean => scope.state._tag === "Closed"

export type CreateAgentOptions = Omit<RunTurnOptions, "session" | "text" | "turnId" | "takeSteering"> & {
  readonly sessionId?: Session["id"]
}

export interface Agent extends AgentDriver {
  readonly id: Session["id"]
  readonly session: Session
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
            const { sessionId, ...selection } = options
            if (sessionId !== undefined && agents.has(sessionId)) {
              return yield* new AgentError({ message: `Session ${sessionId} already has an active agent` })
            }
            const session = yield* (sessionId === undefined ? sessions.create : sessions.resume(sessionId))
            const scope = yield* Scope.fork(pluginScope)
            yield* Scope.addFinalizer(scope, Effect.sync(() => agents.delete(session.id)))
            const driver = yield* makeAgentLoopDriver(
              scope,
              session.id,
              (turn) => loop.runTurn({ ...selection, session, ...turn })
            )
            const agent: Agent = {
              ...driver,
              id: session.id,
              session,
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
