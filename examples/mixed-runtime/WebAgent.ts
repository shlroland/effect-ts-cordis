import type * as DshAgent from "@deepseek-ai/dsh-agent"
import type * as DshLlm from "@deepseek-ai/dsh-llm"
import type * as DshScope from "@deepseek-ai/dsh-scope"
import type { Session as DshSession, SessionSeq, SessionStore, UserMessage } from "@deepseek-ai/dsh-session"
import type { SessionPersistence } from "@deepseek-ai/dsh-session-persistence"
import type { ProjectionHandle } from "@deepseek-ai/dsh-session-projection"
import { type AgentLoop, type OutputDelta, type Session, type SessionManager, withOutput } from "@etsc/agent-runtime"
import { Effect } from "effect"

type Owner = Parameters<DshAgent.AgentFactory["createAgent"]>[0]
type StoredSession = Awaited<ReturnType<SessionPersistence["create"]>>

interface FactoryOptions {
  readonly dsh: {
    readonly agents: Pick<typeof DshAgent, "AgentModel" | "agentEvents">
    readonly messages: Pick<typeof DshLlm, "AssistantStreamAccumulator" | "createAssistantMessage" | "LlmAttemptId">
    readonly scope: Pick<typeof DshScope, "createScope">
  }
  readonly registry: DshAgent.AgentRegistry
  readonly loop: typeof AgentLoop.Service
  readonly sessions: typeof SessionManager.Service
  readonly store: SessionStore
  readonly persistence: SessionPersistence
  readonly selection: ProjectionHandle<DshAgent.ModelSelectionProjectionState>
  readonly modelDirectory: DshLlm.LlmRuntime
  readonly model: string
}

function makeWebAgent(
  { dsh, registry, sessions, loop, selection, modelDirectory, model }: FactoryOptions,
  owner: Owner,
  session: DshSession,
  options: DshAgent.AgentOptions
) {
  let active: { readonly abort: AbortController; readonly done: Promise<void> } | undefined
  let revision = 0
  const unsupported = (): never => {
    throw new Error("The native Web example supports one text prompt at a time")
  }
  const agent: DshAgent.Agent = {
    id: session.id,
    session,
    options,
    get ctx() {
      return scope.ctx
    },
    model: new dsh.agents.AgentModel(selection.readerFor(session), session, options),
    get status() {
      return active === undefined ? "idle" : "running"
    },
    inbox: {
      nextTurn: [],
      nextStep: [],
      clear() {},
      append: unsupported,
      prepend: unsupported,
      replace: () => false,
      remove: () => false,
      splice: unsupported
    },
    whenIdle: () => active?.done ?? Promise.resolve(),
    runMaintenance: (task) => active === undefined ? task(new AbortController().signal) : unsupported(),
    cancel: () => {
      active?.abort.abort()
    },
    send(message, target, wakeup) {
      if (target !== "next-turn" || !wakeup) return unsupported()
      submit(message)
    },
    followup: (message) => submit(message),
    steer: unsupported,
    inject: unsupported
  }
  const scope = dsh.scope.createScope(owner, agent)
  const dispatch = dsh.agents.agentEvents(owner, agent)

  function submit(message: UserMessage) {
    if (active !== undefined || message.content.length === 0) return unsupported()
    const text = message.content.map((part) => part.type === "text" ? part.text : unsupported()).join("\n")
    const currentTurn = registry.turnBoundaryOf(session).lastTurn + 1
    const position = { turn: currentTurn, step: 1 }
    const route = agent.model.current()
    const attemptId = dsh.messages.LlmAttemptId(`${session.id}:${currentTurn}:etsc`)
    const abort = new AbortController()
    const stream = new dsh.messages.AssistantStreamAccumulator()
    let chunkIndex = 0
    let blockIndex = 0
    let block: OutputDelta | undefined
    let assistantSeq: SessionSeq | undefined
    const emit = (chunk: DshLlm.StreamChunk) => {
      const { time } = stream.push({ time: Date.now(), chunk })
      dispatch.emit("agent/assistant-stream", {
        frame: { type: "chunk", attemptId, revision: ++revision, index: chunkIndex++, time, chunk }
      })
    }
    const closeBlock = () => {
      if (block === undefined) return
      emit({ type: "block-end", index: blockIndex++, block })
      block = undefined
    }
    const append: Session["append"] = (event) =>
      Effect.sync(() => {
        switch (event.kind) {
          case "turn-started":
            session.append("turn/start", { turn: currentTurn })
            session.append("step/start", position)
            dispatch.emit("agent/assistant-stream", {
              frame: { type: "start", attemptId, revision: ++revision, ...position }
            })
            break
          case "user":
            session.append("user/message", message, { surfaceOp: "append" })
            break
          case "assistant":
            closeBlock()
            if (!event.interrupted) emit({ type: "finish", reason: { kind: "stop" } })
            assistantSeq = session.append("assistant/message", {
              ...position,
              message: dsh.messages.createAssistantMessage({
                content: [...(event.content ?? [{ type: "text", text: event.text }])],
                source: { provider: route?.provider ?? "deepseek-official", model: route?.model ?? model }
              }),
              stream: [...stream.snapshot()],
              ...(event.interrupted ? { interrupted: true } : {})
            }, { surfaceOp: "append" }).seq
            break
          case "turn-ended":
            dispatch.emit("agent/assistant-stream", {
              frame: {
                type: "end",
                attemptId,
                revision: ++revision,
                index: chunkIndex,
                outcome: assistantSeq === undefined
                  ? { kind: "abandoned" }
                  : { kind: "committed", eventType: "assistant/message", seq: assistantSeq }
              }
            })
            session.append("step/end", position)
            session.append("turn/end", {
              turn: currentTurn,
              reason: event.status === "completed"
                ? { kind: "completed" }
                : event.status === "interrupted"
                ? { kind: "aborted", reason: { kind: "user" } }
                : { kind: "error", error: { message: "ETSC turn failed", code: "UNKNOWN" } }
            })
            break
        }
      })
    const done = Promise.resolve().then(() =>
      registry.withInitiator(agent, () =>
        Effect.runPromise(
          Effect.gen(function*() {
            const native = yield* sessions.resume(session.id)
            let reasoningEffort = route?.reasoningEffort
            if (reasoningEffort === undefined && route !== undefined) {
              const info = yield* Effect.tryPromise((signal) =>
                modelDirectory.resolveModelInfo(route.provider, route.model, signal)
              )
              reasoningEffort = info.reasoning?.defaultEffort
            }
            yield* loop.runTurn({
              provider: "deepseek",
              model: route?.model ?? model,
              ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
              session: { ...native, append },
              text,
              maxSteps: 1
            }).pipe(withOutput((delta) => {
              if (block?.type !== delta.type) {
                closeBlock()
                block = { type: delta.type, text: "" }
                emit({ type: "block-start", index: blockIndex, blockType: delta.type })
              }
              block = { type: delta.type, text: block.text + delta.text }
              emit({
                type: delta.type === "text" ? "text-delta" : "reasoning-delta",
                index: blockIndex,
                text: delta.text
              })
            }))
          }),
          { signal: abort.signal }
        ))
    ).catch((error: unknown) => {
      if (!abort.signal.aborted) dispatch.emit("agent/error", { ...position, error })
    }).finally(() => {
      active = undefined
      dispatch.emit("agent/status", { status: "idle" })
    })
    active = { abort, done }
    dispatch.emit("agent/status", { status: "running" })
  }

  return { agent, scope }
}

export function webAgentFactory(
  options: FactoryOptions
): DshAgent.AgentFactory & { readonly dispose: () => Promise<void> } {
  const owned = new Set<() => Promise<void>>()

  async function publish(
    owner: Owner,
    session: DshSession,
    stored: StoredSession,
    agentOptions: DshAgent.AgentOptions,
    setup: DshAgent.AgentSetup | undefined,
    signal: AbortSignal | undefined,
    source: "startup" | "resume"
  ): Promise<DshAgent.AgentHandle> {
    let live: ReturnType<typeof makeWebAgent>
    try {
      signal?.throwIfAborted()
      live = makeWebAgent(options, owner, session, agentOptions)
    } catch (error) {
      await stored.close()
      throw error
    }
    const { agent, scope } = live
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let closing: Promise<void> | undefined
    const teardown = () =>
      closing ??= (async () => {
        agent.cancel({ kind: "disposed" })
        await agent.whenIdle()
        try {
          try {
            await scope.dispose()
          } finally {
            await stored.close()
          }
        } finally {
          detachAgent?.()
          detachSession?.()
          owned.delete(teardown)
        }
      })()
    owned.add(teardown)
    let removeOwner: (() => void | Promise<void>) | undefined
    const dispose = async () => {
      try {
        await teardown()
      } finally {
        await removeOwner?.()
      }
    }
    try {
      removeOwner = owner.effect(() => teardown)
      signal?.throwIfAborted()
      detachSession = options.store.enter(session)
      options.store.announce(session)
      const commit = await setup?.(agent.ctx, agent)
      signal?.throwIfAborted()
      owner.fiber.assertActive()
      if (closing !== undefined) throw new Error("The native Web Agent closed during setup")
      commit?.commit()
      detachAgent = options.registry.enter(agent)
      await options.registry.announce(agent, source, signal)
      return { agent, dispose }
    } catch (error) {
      await dispose()
      throw error
    }
  }

  return {
    dispose: async () => {
      await Promise.all([...owned].map((close) => close()))
    },
    async createAgent(
      owner,
      { sessionId, meta, seed, inheritedEventCount, parentSource, agentOptions = {}, setup, signal }
    ) {
      if (seed !== undefined || parentSource !== undefined) {
        throw new Error("The native Web example opens ordinary text sessions")
      }
      const session = options.store.prepare(sessionId, {
        ...(meta === undefined ? {} : { meta }),
        ...(inheritedEventCount === undefined ? {} : { inheritedEventCount })
      })
      const stored = await options.persistence.create(session.header, {
        inheritedEventCount: session.inheritedEventCount,
        ...(signal === undefined ? {} : { signal })
      })
      return publish(owner, session, stored, agentOptions, setup, signal, "startup")
    },
    async resume(owner, { resumeSessionId, agentOptions = {}, setup, signal }) {
      const stored = await options.persistence.open(
        resumeSessionId,
        "write",
        signal === undefined ? {} : { signal }
      )
      let session: DshSession
      try {
        const saved = await stored.read(0)
        session = options.store.prepare(resumeSessionId, {
          seed: [...saved.events],
          meta: structuredClone(stored.header),
          inheritedEventCount: stored.inheritedEventCount,
          eventState: saved.eventState
        })
      } catch (error) {
        await stored.close()
        throw error
      }
      return publish(owner, session, stored, agentOptions, setup, signal, "resume")
    }
  }
}
