import type { PermissionTarget } from "@etsc/agent-runtime"
import { Schema } from "effect"

export const PermissionRule = Schema.Struct({
  action: Schema.NonEmptyString,
  resource: Schema.NonEmptyString,
  effect: Schema.Literals(["allow", "deny", "ask"])
})
export type PermissionRule = typeof PermissionRule.Type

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
