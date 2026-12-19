import {
  type PermissionPolicy,
  type PermissionRequest,
  permissionTargetKey,
  ToolError,
  Tools
} from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Events } from "@etsc/event"
import { Effect, Schema } from "effect"
import { Approval, approvalPlugin, PermissionEvents } from "./Approval.ts"
import { evaluatePermission, PermissionRule, permissionVisible } from "./Rules.ts"

export const PermissionsOptions = Schema.Struct({
  rules: Schema.optional(Schema.Array(PermissionRule)),
  interactive: Schema.optional(Schema.Boolean),
  timeoutMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(2147483647)))
})
export type PermissionsOptions = typeof PermissionsOptions.Type

export const Permission = Plugin.service("@etsc/agent-permissions/Permission")<
  PermissionPolicy & {
    readonly clearSession: (sessionId: string) => Effect.Effect<void>
  }
>()

export const permissionsPlugin = (options: PermissionsOptions = {}) => plugin({ config: options })

export function plugin(entry: { readonly config?: unknown }) {
  const { rules = [], interactive = false, timeoutMs = 60_000 } = Schema.decodeUnknownSync(PermissionsOptions)(
    entry.config === undefined ? {} : entry.config,
    { onExcessProperty: "error" }
  )

  return Plugin.effect(Permission, function*() {
    const tools = yield* Tools
    const approval = yield* Approval
    const events = yield* Events.Events
    const grants = new Map<string, Set<string>>()

    const authorize = Effect.fnUntraced(function*(request: PermissionRequest) {
      const { targets, onceOnly, ...context } = request
      const { sessionId, tool } = context
      const actions = targets.map(({ action }) => action)
      const audit = (outcome: Events.EventPayload<PermissionEvents, typeof PermissionEvents.Decision>["outcome"]) =>
        events.emit(PermissionEvents.Decision, { ...context, actions, outcome })
      const decisions = targets.map((target) => evaluatePermission(rules, target))
      if (decisions.includes("deny")) {
        yield* audit("deny")
        return yield* new ToolError({ message: `Permission denied for ${tool}` })
      }
      if (!decisions.includes("ask")) return yield* audit("allow")

      const key = permissionTargetKey(targets)
      if (!onceOnly && sessionId && grants.get(sessionId)?.has(key)) return yield* audit("session")
      const outcome = yield* approval.request(request).pipe(Effect.onInterrupt(() => audit("cancelled")))
      yield* audit(outcome)
      if (outcome === "allow-once") return
      if (outcome === "allow-session" && sessionId && !onceOnly) {
        const session = grants.get(sessionId) ?? new Set<string>()
        session.add(key)
        grants.set(sessionId, session)
        return
      }
      return yield* new ToolError({ message: `Approval ${outcome === "reject" ? "rejected" : outcome} for ${tool}` })
    })

    const policy = Permission.of({
      authorize,
      visible: (action, resource) => permissionVisible(rules, action, resource),
      clearSession: (id) =>
        Effect.sync(() => {
          grants.delete(id)
        })
    })
    yield* tools.registerPolicy(policy)
    return policy
  }).pipe(Plugin.requires([Tools, Approval]), Plugin.provide(approvalPlugin(interactive, timeoutMs)))
}
