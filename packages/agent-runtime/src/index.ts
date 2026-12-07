import { Plugin } from "@etsc/core"
import { Predicate } from "effect"
import { agentLoopPlugin } from "./AgentLoop.ts"
import { agentsPlugin } from "./Agents.ts"
import { llmPlugin } from "./Llm.ts"
import { sessionsPlugin } from "./Session.ts"
import { systemPromptPlugin } from "./SystemPrompt.ts"
import { toolsPlugin } from "./Tools.ts"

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
  type AgentSubmission,
  type CreateAgentOptions
} from "./Agents.ts"
export { type Inbox, type InboxTarget, makeInbox, type PendingMessage, PendingMessageId } from "./Inbox.ts"
export { Llm, LlmError, llmPlugin, type LlmProvider, type LlmRequest, type LlmResponse } from "./Llm.ts"
export {
  type DshSession,
  type DshSessionsOptions,
  type HistorySegment,
  HistorySegmentId,
  type Session,
  SessionError,
  type SessionEvent,
  type SessionRecord,
  Sessions,
  sessionsPlugin,
  type SessionState,
  type ToolResult,
  TurnId
} from "./Session.ts"
export {
  type PromptContext,
  type PromptSection,
  SystemPrompt,
  SystemPromptError,
  systemPromptPlugin
} from "./SystemPrompt.ts"
export { type DshToolsOptions, type Tool, type ToolDefinition, ToolError, Tools, toolsPlugin } from "./Tools.ts"

export const plugin = (entry?: { readonly config?: unknown }) => {
  const config = Predicate.isObject(entry?.config) ? entry.config : undefined
  return Plugin.mergeAll(
    sessionsPlugin(),
    toolsPlugin(),
    llmPlugin(),
    systemPromptPlugin(config),
    agentLoopPlugin(),
    agentsPlugin()
  )
}
