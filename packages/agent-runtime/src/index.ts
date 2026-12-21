import { Plugin } from "@etsc/core"
import { Predicate } from "effect"
import { agentLoopPlugin } from "./AgentLoop.ts"
import { agentsPlugin } from "./Agents.ts"
import { cordisSessions, type DshSessionsOptions } from "./compat/CordisSessions.ts"
import { cordisTools, type DshToolsOptions } from "./compat/CordisTools.ts"
import { llmPlugin } from "./Llm.ts"
import { nativeSessionManagerPlugin } from "./Session.ts"
import { systemPromptPlugin } from "./SystemPrompt.ts"
import { toolsPlugin as nativeToolsPlugin } from "./Tools.ts"

export {
  memorySessionPersistencePlugin,
  SessionId,
  type SessionLog,
  SessionLogEntry,
  SessionLogHeader,
  SessionPersistence,
  SessionPersistenceError
} from "@etsc/session-persistence"
export {
  AgentLoop,
  AgentLoopError,
  agentLoopPlugin,
  type OutputDelta,
  type RunTurnOptions,
  withOutput
} from "./AgentLoop.ts"
export {
  AgentEvents,
  type AgentLoopEvents,
  type CompletedStep,
  type ModelRequestError,
  type ModelStep,
  type RequestCapacityCheck,
  type StepDecision,
  type UsageBaseline
} from "./AgentLoopEvents.ts"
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
export * as ContextBudget from "./ContextBudget.ts"
export * as ContextBudgets from "./ContextBudgets.ts"
export {
  type ContextChange,
  type ContextEntry,
  ContextMessages,
  contextMessagesPlugin,
  type ContextPlan,
  type ContextPreparation,
  type ContextProvider,
  type ContextProviderState,
  type InputContextProvider,
  type PlannedContextProvider,
  type PrepareContext
} from "./ContextMessages.ts"
export { type Inbox, type InboxTarget, makeInbox, type PendingMessage, PendingMessageId } from "./Inbox.ts"
export { Llm, LlmError, llmPlugin, type LlmProvider, type LlmRequest, type LlmResponse } from "./Llm.ts"
export * as Model from "./Model.ts"
export * as Provider from "./Provider.ts"
export { ProviderUsage, requestPrefix } from "./ProviderUsage.ts"
export { RuntimeEvent } from "./RuntimeEvent.ts"
export {
  ContextMessage,
  type HistorySegment,
  HistorySegmentId,
  type PendingTool,
  type Session,
  SessionError,
  type SessionEvent,
  SessionManager,
  SessionPosition,
  type SessionRecord,
  type SessionSnapshot,
  type SessionState,
  type ToolResult,
  TurnId
} from "./Session.ts"
export {
  type PromptContext,
  type PromptSection,
  type RenderedPrompt,
  SystemPrompt,
  SystemPromptError,
  systemPromptPlugin
} from "./SystemPrompt.ts"
export {
  type PermissionPolicy,
  type PermissionRequest,
  type PermissionTarget,
  permissionTargetKey,
  type ToolPermission
} from "./ToolPermission.ts"
export { makeTool, type Tool, type ToolCall, type ToolDefinition, ToolError, ToolEvents, Tools } from "./Tools.ts"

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
    nativeSessionManagerPlugin(),
    nativeToolsPlugin(),
    llmPlugin(),
    systemPromptPlugin(config),
    agentLoopPlugin(),
    agentsPlugin()
  )
}

export { CompactionCommit, type CompactionOutcome, type CompactionSnapshot } from "./ContextCompaction.ts"

export { type PromptSources, renderContextText, toPrompt } from "./AgentPrompt.ts"
export { compactionRecord } from "./ContextCompaction.ts"
export { decodeSessionEvent, nativeEventRecord } from "./Session.ts"

export { type CompactionBoundary, covers as compactionCovers, type StepBoundary } from "./CompactionBoundaries.ts"
export { type RepeatToolReminderOptions, repeatToolReminderPlugin } from "./RepeatToolReminder.ts"
export { projectSessionHistory, scanCompactionHistory } from "./Session.ts"
