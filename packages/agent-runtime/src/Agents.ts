import { Plugin } from "@etsc/core"
import { Effect, Exit, Fiber, Schema, Scope } from "effect"
import { AgentLoop, type RunTurnOptions } from "./AgentLoop.ts"
import { type Session, Sessions } from "./Session.ts"

const isScopeClosed = (scope: Scope.Scope): boolean => scope.state._tag === "Closed"

export class AgentError extends Schema.TaggedError<AgentError>()("AgentError", {
  message: Schema.String
}) {}

export type CreateAgentOptions = Omit<RunTurnOptions, "session" | "text">

type SendError = AgentError | Effect.Error<ReturnType<typeof AgentLoop.Service.runTurn>>

export interface Agent {
  readonly id: Session["id"]
  readonly session: Session
  readonly send: (text: string) => Effect.Effect<string, SendError>
  readonly dispose: Effect.Effect<void>
}

export const Agents = Plugin.service<{
  readonly create: (options: CreateAgentOptions) => Effect.Effect<
    Agent,
    AgentError | Effect.Error<typeof Sessions.Service.open>,
    Scope.Scope
  >
  readonly get: (id: Agent["id"]) => Effect.Effect<Agent | undefined>
  readonly list: Effect.Effect<ReadonlyArray<Agent>>
}>("@etsc/agent-runtime/Agents")

export const agentsPlugin = () =>
  Plugin.effect(Agents, function*() {
    const sessions = yield* Sessions
    const loop = yield* AgentLoop
    const pluginScope = yield* Effect.scope
    const agents = new Map<Agent["id"], Agent>()

    return {
      create: (options) =>
        Effect.acquireRelease(
          Effect.gen(function*() {
            const owner = yield* Effect.scope
            if (isScopeClosed(owner) || isScopeClosed(pluginScope)) {
              return yield* new AgentError({ message: "Cannot create an agent in a closed scope" })
            }
            const selection = { ...options }
            const session = yield* sessions.open
            const scope = yield* Scope.fork(pluginScope)
            const agent: Agent = {
              id: session.id,
              session,
              send: (text) =>
                Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function*() {
                    if (isScopeClosed(scope)) {
                      return yield* new AgentError({ message: `Agent ${session.id} is closed` })
                    }
                    const turn = yield* Effect.forkIn(loop.runTurn({ ...selection, session, text }), scope)
                    return yield* restore(Fiber.join(turn)).pipe(Effect.onInterrupt(() => Fiber.interrupt(turn)))
                  })
                ),
              dispose: Scope.close(scope, Exit.void)
            }
            yield* Scope.addFinalizer(scope, Effect.sync(() => agents.delete(agent.id)))
            return yield* Effect.suspend(() => {
              if (isScopeClosed(scope)) {
                return new AgentError({ message: "Cannot create an agent in a closed scope" })
              }
              agents.set(agent.id, agent)
              return Effect.succeed(agent)
            })
          }),
          (agent) => agent.dispose
        ),
      get: (id) => Effect.sync(() => agents.get(id)),
      list: Effect.sync(() => [...agents.values()])
    }
  }).pipe(Plugin.requires([Sessions, AgentLoop]))
