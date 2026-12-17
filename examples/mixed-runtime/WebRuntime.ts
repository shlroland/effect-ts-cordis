import type * as DshAgentModule from "@deepseek-ai/dsh-agent"
import type * as DshLlmModule from "@deepseek-ai/dsh-llm"
import type * as DshScopeModule from "@deepseek-ai/dsh-scope"
import type { SessionStore } from "@deepseek-ai/dsh-session"
import type { SessionDataService } from "@deepseek-ai/dsh-session-data"
import type { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection"
import {
  AgentLoop,
  agentLoopPlugin,
  Llm,
  llmPlugin,
  Model,
  SessionManager,
  sessionManagerPlugin,
  systemPromptPlugin,
  toolsPlugin
} from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect } from "effect"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { deepSeek } from "../chatbot/DeepSeek.ts"
import { webAgentFactory } from "./WebAgent.ts"

const DshAgents = Plugin.service("agents")<DshAgentModule.AgentRegistry>()
const DshLlm = Plugin.service("llm")<DshLlmModule.LlmRuntime>()
const DshProjections = Plugin.service("sessionProjections")<SessionProjectionRegistry>()
const DshSessions = Plugin.service("sessions")<SessionStore>()
const DshSessionData = Plugin.service("sessionData")<SessionDataService>()
const WebAgentReady = Plugin.service("etscWebAgent")<boolean>()

export const nativeWebRuntime = (installAnchor: string) => {
  const resolve = createRequire(installAnchor).resolve
  const load = Effect.promise(async () => {
    const agents: typeof DshAgentModule = await import(
      pathToFileURL(resolve("@deepseek-ai/dsh-agent")).href
    )
    const messages: typeof DshLlmModule = await import(
      pathToFileURL(resolve("@deepseek-ai/dsh-llm")).href
    )
    const scope: typeof DshScopeModule = await import(
      pathToFileURL(resolve("@deepseek-ai/dsh-scope")).href
    )
    return { agents, messages, scope }
  })
  const register = Plugin.effect(WebAgentReady, function*() {
    const dsh = yield* load
    const registry = yield* DshAgents
    const projections = yield* DshProjections
    const store = yield* DshSessions
    const dataService = yield* DshSessionData
    const loop = yield* AgentLoop
    const sessions = yield* SessionManager
    const llm = yield* Llm
    const modelDirectory = yield* DshLlm
    const { model, provider } = yield* deepSeek
    const defaultModel = Model.make({ providerId: "deepseek", id: model })
    yield* llm.registerProvider(defaultModel.providerId, provider)
    const selection = yield* Effect.acquireRelease(
      Effect.promise(() => projections.register(dsh.agents.modelSelectionProjectionDefinition)),
      (handle) => Effect.promise(() => handle.dispose())
    )
    const factory = webAgentFactory({
      dsh,
      registry,
      loop,
      sessions,
      store,
      dataService,
      selection,
      modelDirectory,
      defaultModel
    })
    yield* Effect.acquireRelease(
      Effect.sync(() => registry.setFactory(factory)),
      (dispose) =>
        Effect.promise(async () => {
          await dispose()
          await factory.dispose()
        })
    )
    return true
  }).pipe(
    Plugin.requires([DshAgents, DshLlm, DshProjections, DshSessions, DshSessionData, AgentLoop, SessionManager, Llm])
  )

  return Plugin.mergeAll(
    sessionManagerPlugin({
      createUserMessage: () => {
        throw new Error("The Web Agent supplies the original DSH message")
      },
      appendNativeRecord: () => {
        throw new Error("The Web Agent writes canonical DSH events")
      }
    }),
    toolsPlugin(),
    llmPlugin(),
    systemPromptPlugin(),
    agentLoopPlugin(),
    register
  )
}
