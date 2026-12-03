import { Plugin } from "@etsc/core"
import { sessionsPlugin } from "./Session.ts"
import { toolsPlugin } from "./Tools.ts"

export { type DshSession, dshSessionsPlugin } from "./DshSessions.ts"
export { type DshToolsOptions, dshToolsPlugin } from "./DshTools.ts"

export {
  type Session,
  SessionError,
  type SessionEvent,
  type SessionRecord,
  Sessions,
  type ToolResult
} from "./Session.ts"
export { type Tool, type ToolDefinition, ToolError, Tools, toolsPlugin } from "./Tools.ts"

export const plugin = () => Plugin.mergeAll(sessionsPlugin, toolsPlugin)
