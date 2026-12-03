import { Plugin } from "@etsc/core"
import { sessionsPlugin } from "./Session.ts"
import { toolsPlugin } from "./Tools.ts"

export { type DshToolsOptions, dshToolsPlugin } from "./DshTools.ts"

export { type SessionEvent, Sessions, type ToolResult } from "./Session.ts"
export { type Tool, type ToolDefinition, ToolError, Tools } from "./Tools.ts"

export const plugin = () => Plugin.mergeAll(sessionsPlugin, toolsPlugin)
