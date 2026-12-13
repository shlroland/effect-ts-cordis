# @etsc/agent-runtime

Effect plugins for agents, model requests, system prompts, tools, and sessions. Install `@etsc/agent-runtime@alpha` with `@etsc/app-boot@alpha`, `@etsc/session-persistence@alpha`, and Effect `^4.1.4` to use the default runtime in an ETSC application.

```toml
[[plugins]]
id = "runtime"
name = "@etsc/agent-runtime"

[[plugins]]
id = "session-persistence"
name = "@etsc/session-persistence"
```

Register an LLM provider with `Llm.registerProvider()` before sending a message. The persistence plugin in this profile keeps sessions in memory. For durable sessions, select `@etsc/session-persistence-jsonl` and configure its storage directory.

For custom compositions, declare `@etsc/agent-runtime/tools`, `/llm`, `/system-prompt`, `/session`, `/agent-loop`, and `/agents` individually in TOML or in a DSH YAML profile launched by ETSC. The subpaths expose the same service definitions as the package root.

## Context messages

The agent loop supplies `ContextMessages`. Register a scoped provider for state that can change between steps. Each provider receives the same visible history and returns its complete current set of entries. Stable keys let the runtime append only additions, replacements and removals. An empty map withdraws all previously visible entries from that provider.

```ts
import { ContextMessages } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect } from "effect"

export const environment = Plugin.gen(function*() {
  const contexts = yield* ContextMessages
  yield* contexts.register({
    name: "environment",
    order: 20,
    prepare: () => Effect.succeed(new Map([["platform", "The host runs Linux."]]))
  })
}).pipe(Plugin.requires(ContextMessages))
```

For context tied to a new user input, register an `InputContextProvider` with `{ name, order, onInput }`. The handler receives `{ sessionId, text }` once per admitted input, including steering. Return text to contribute a one-time context message or `undefined` to skip the input. These messages join the same commit as state updates. Request refreshes and session replay never expand previous inputs.

For an individual notification, call `yield* session.enqueueContext({ source: "build", text: "Build finished." })`. The next step commits queued notifications after provider updates. Refreshing the same step leaves new notifications queued. Each enqueue represents one delivery, even for identical text. Pending notifications live in memory until the session commits them.

`toPrompt` groups adjacent user inputs and context messages into one `user` message with an ordered text part per entry. Each context part is wrapped in `<context>` tags. The source and metadata stay in the session log. Assistant messages and their tool results separate groups. Adapters for models that require plain strings should join the text parts in order with a separator.

## Tool permissions

Add `@etsc/agent-runtime/permissions` to a profile that supplies `Tools`, or mount `permissionsPlugin(options)`. Existing profiles keep their current tool hooks. Wait for the `Permission` service before accepting requests in a host that requires a policy.

```toml
[[plugins]]
id = "permissions"
name = "@etsc/agent-runtime/permissions"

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
import { Approval, type ApprovalDecision, type ApprovalRequest, type PermissionEvents } from "@etsc/agent-runtime"
import { Events } from "@etsc/core"
import { Effect } from "effect"

// Inside the host's scoped Effect, showApproval presents the targets to a trusted operator.
const approval = yield* launched.registry.get(Approval)
const events = Events.typed<PermissionEvents>(launched.events)
yield* events.on("etsc/approval/requested", (request) => Effect.sync(() => showApproval(request)))
const answer = (request: ApprovalRequest, decision: ApprovalDecision) =>
  approval.respond({ ...request, decision })
```

Reply with `allow-once`, `allow-session` or `reject`. Use `approval.cancel(request)` to decline a pending request without interrupting the turn. Use `agent.cancelTurn(turnId)` to interrupt the turn. Stale, duplicate and wrong-session replies return `false`. A session grant covers the same ordered action, resource and working directory tuples in that session. Grants live in memory until `permission.clearSession(sessionId)` or plugin disposal. Calls without a session and tools without declared targets only support single-use approval.

Declare a tool's `permission.action` and `permission.resolve(input)` alongside its schema. The resolver runs on validated input and must be repeatable because targets are checked again after approval. Tools without a declaration use their name for both action and resource. A blanket denial hides the tool from future model snapshots unless there is a later exception. Existing `etsc/tools/pre-execute` listeners can still reject calls. Removing the active policy closes access until a replacement is installed.

Only the trusted host should receive `etsc/approval/requested` because targets can contain full commands. The `etsc/approval/resolved` and `etsc/permission/decision` events omit target contents. Approval events stay out of session history. Normal tool arguments and results are still recorded. See [workspace tool permissions](../workspace-tools/README.md#permission-targets) for the scope of each action.
