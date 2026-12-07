import { Plugin } from "@etsc/core"
import { Predicate, Schema } from "effect"
import { agentLoopPlugin } from "./AgentLoop.ts"
import { agentsPlugin } from "./Agents.ts"
import { cordisSessions, type DshSessionsOptions } from "./compat/CordisSessions.ts"
import { cordisTools, type DshToolsOptions } from "./compat/CordisTools.ts"
import { JsonlSessionPersistenceConfig, makeJsonlSessionPersistence } from "./JsonlSessionPersistence.ts"
import { llmPlugin } from "./Llm.ts"
import { nativeSessionManagerPlugin } from "./Session.ts"
import { memorySessionPersistencePlugin, SessionPersistence } from "./SessionPersistence.ts"
import { systemPromptPlugin } from "./SystemPrompt.ts"
import { toolsPlugin as nativeToolsPlugin } from "./Tools.ts"

export {
  AgentLoop,
  AgentLoopError,
  agentLoopPlugin,
  type OutputDelta,
  type RunTurnOptions,
  withOutput
} from "./AgentLoop.ts"
export {
  type Agent,
  AgentError,
  Agents,
  agentsPlugin,
  type AgentState,
  type AgentSubmission,
  type CreateAgentOptions
} from "./Agents.ts"
export type { DshSession, DshSessionsOptions } from "./compat/CordisSessions.ts"
export type { DshToolsOptions } from "./compat/CordisTools.ts"
export { type Inbox, type InboxTarget, makeInbox, type PendingMessage, PendingMessageId } from "./Inbox.ts"
export { JsonlSessionPersistenceConfig, jsonlSessionPersistencePlugin } from "./JsonlSessionPersistence.ts"
export { Llm, LlmError, llmPlugin, type LlmProvider, type LlmRequest, type LlmResponse } from "./Llm.ts"
export {
  type HistorySegment,
  HistorySegmentId,
  type Session,
  SessionError,
  type SessionEvent,
  SessionManager,
  type SessionRecord,
  type SessionState,
  type ToolResult,
  TurnId
} from "./Session.ts"
export {
  memorySessionPersistencePlugin,
  SessionId,
  type SessionLog,
  SessionLogEntry,
  SessionLogHeader,
  SessionPersistence,
  SessionPersistenceError
} from "./SessionPersistence.ts"
export {
  type PromptContext,
  type PromptSection,
  SystemPrompt,
  SystemPromptError,
  systemPromptPlugin
} from "./SystemPrompt.ts"
export { type Tool, type ToolDefinition, ToolError, Tools } from "./Tools.ts"

export function sessionManagerPlugin(): ReturnType<typeof nativeSessionManagerPlugin>
export function sessionManagerPlugin(options: DshSessionsOptions): ReturnType<typeof cordisSessions>
export function sessionManagerPlugin(options?: DshSessionsOptions) {
  return options === undefined ? nativeSessionManagerPlugin() : cordisSessions(options)
}

export function toolsPlugin(): ReturnType<typeof nativeToolsPlugin>
export function toolsPlugin(options: DshToolsOptions): ReturnType<typeof cordisTools>
export function toolsPlugin(options?: DshToolsOptions) {
  return options === undefined ? nativeToolsPlugin() : cordisTools(options)
}

export const plugin = (entry?: { readonly config?: unknown }) => {
  const config = Predicate.isObject(entry?.config) ? entry.config : undefined
  return Plugin.mergeAll(
    config?.sessionPersistence === undefined
      ? memorySessionPersistencePlugin()
      : Plugin.effect(SessionPersistence, function*() {
        const options = yield* Schema.decodeUnknownEffect(JsonlSessionPersistenceConfig)(config.sessionPersistence)
        return yield* makeJsonlSessionPersistence(options)
      }),
    nativeSessionManagerPlugin(),
    nativeToolsPlugin(),
    llmPlugin(),
    systemPromptPlugin(config),
    agentLoopPlugin(),
    agentsPlugin()
  )
}
