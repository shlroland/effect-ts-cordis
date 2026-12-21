# @etsc/agent-permissions

This optional plugin supplies ordered tool rules, session grants and interactive approvals for `@etsc/agent-runtime`.

## Migration

Install `@etsc/agent-permissions` in the host and replace `@etsc/agent-runtime/permissions` in plugin profiles. Import `Permission`, `Approval`, `permissionsPlugin`, rule helpers and approval types from `@etsc/agent-permissions`. The service keys are now `@etsc/agent-permissions/Permission` and `@etsc/agent-permissions/Approval`. Existing rule configuration and event names are unchanged.

Tool authors continue to import `ToolPermission`, `PermissionTarget`, `PermissionRequest` and `PermissionPolicy` from `@etsc/agent-runtime`.

## Tool permissions

Add `@etsc/agent-permissions` to a profile that supplies `Tools`, or mount `permissionsPlugin(options)`. Existing profiles keep their current tool hooks. Wait for the `Permission` service before accepting requests in a host that requires a policy.

```toml
[[plugins]]
id = "permissions"
name = "@etsc/agent-permissions"

[plugins.config]
interactive = false
rules = [
  { action = "read", resource = "*", effect = "allow" },
  { action = "read", resource = "*/.env", effect = "deny" },
  { action = "external_directory", resource = "*", effect = "deny" },
  { action = "edit", resource = "*", effect = "ask" },
  { action = "shell", resource = "*", effect = "deny" }
]
```

For each target the last matching rule wins. An action matches its exact name or `*`. A resource matches the entire string, with `*` spanning any characters including path separators. Shell commands require an exact string or the single catch-all `*`. An unmatched target requires approval. Any denial blocks the call. Remaining approvals for a call share one request.

The default noninteractive mode rejects pending questions immediately. Set `interactive = true` for a host that handles requests. The default timeout is 60,000 ms. Configure `timeoutMs` to change it. The host can subscribe before starting a turn or recover outstanding requests from `approval.pending`.

```ts
import { Approval, type ApprovalDecision, type ApprovalRequest, PermissionEvents } from "@etsc/agent-permissions"
import { Effect } from "effect"

// Inside the host's scoped Effect, showApproval presents the targets to a trusted operator.
const registerApprovals = Effect.gen(function*() {
  const approval = yield* launched.registry.get(Approval)
  yield* launched.events.on(PermissionEvents.ApprovalRequested, (request) => Effect.sync(() => showApproval(request)))
  return (request: ApprovalRequest, decision: ApprovalDecision) => approval.respond({ ...request, decision })
})
```

For a session-scoped view, `yield* approval.changes(sessionId)` registers both request and resolution listeners in the caller's Scope and returns a stream of refresh signals. Read `approval.pending` after registration and on each signal, filtering by session ID. Signals can coalesce. [Headless connections](../agent-headless/README.md#interactive-approvals) provide this filtering and bind replies to the session.

Reply with `allow-once`, `allow-session` or `reject`. Use `approval.cancel(request)` to decline a pending request without interrupting the turn. Use `agent.cancelTurn(turnId)` to interrupt the turn. Stale, duplicate and wrong-session replies return `false`. A session grant covers the same ordered action, resource, working directory and optional environment binding tuples in that session. Grants live in memory until `permission.clearSession(sessionId)` or plugin disposal. Calls without a session and tools without declared targets only support single-use approval.

Declare a tool's `permission.action` and `permission.resolve(input)` alongside its schema. The resolver runs on validated input and must be repeatable because targets are checked again after approval. Tools without a declaration use their name for both action and resource. A blanket denial hides the tool from future model snapshots unless there is a later exception. Existing `etsc/tools/pre-execute` listeners can still reject calls. Removing the active policy closes access until a replacement is installed.

Only the trusted host should receive `etsc/approval/requested` because targets can contain full commands. The `etsc/approval/resolved` and `etsc/permission/decision` events omit target contents. Approval events stay out of session history. Normal tool arguments and results are still recorded. See [workspace tool permissions](../workspace-tools/README.md#permission-targets) for the scope of each action.
