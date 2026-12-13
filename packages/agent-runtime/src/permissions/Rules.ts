import { type Effect, Schema } from "effect"
import type { ToolError } from "../Tools.ts"

export const PermissionRule = Schema.Struct({
  action: Schema.NonEmptyString,
  resource: Schema.NonEmptyString,
  effect: Schema.Literals(["allow", "deny", "ask"])
})
export type PermissionRule = typeof PermissionRule.Type

export interface PermissionTarget {
  readonly action: string
  readonly resource: string
  readonly cwd?: string
}

export interface PermissionRequest {
  readonly tool: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly step?: number
  readonly callId?: string
  readonly targets: readonly [PermissionTarget, ...Array<PermissionTarget>]
  /** Calls without a session or declared targets cannot receive reusable grants. */
  readonly onceOnly?: boolean
}

export interface PermissionPolicy {
  readonly visible: (action: string, resource?: string) => boolean
  readonly authorize: (request: PermissionRequest) => Effect.Effect<void, ToolError>
}

export function targetKey(targets: PermissionRequest["targets"]) {
  return JSON.stringify(targets.map(({ action, resource, cwd }) => [action, resource, cwd]))
}

function matches(pattern: string, { resource, action }: PermissionTarget) {
  if (pattern === "*" || pattern === resource) return true
  // Commands are opaque. An embedded shell glob must never authorize a command prefix.
  if (action === "shell" || !pattern.includes("*")) return false
  const parts = pattern.split("*")
  const first = parts.shift()!
  const last = parts.pop()!
  if (!resource.startsWith(first) || !resource.endsWith(last)) return false
  let offset = first.length
  for (const part of parts) {
    const index = resource.indexOf(part, offset)
    if (index < 0) return false
    offset = index + part.length
  }
  return offset <= resource.length - last.length
}

export function evaluatePermission(rules: ReadonlyArray<PermissionRule>, target: PermissionTarget) {
  return rules.findLast((rule) =>
    (rule.action === "*" || rule.action === target.action) && matches(rule.resource, target)
  )?.effect ?? "ask"
}

export function permissionVisible(rules: ReadonlyArray<PermissionRule>, action: string, resource?: string) {
  if (resource !== undefined) return evaluatePermission(rules, { action, resource }) !== "deny"
  // Only hide an action when a blanket deny has no later exceptions.
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]!
    if (rule.action !== "*" && rule.action !== action) continue
    if (rule.effect !== "deny") return true
    if (rule.resource === "*") return false
  }
  return true
}
