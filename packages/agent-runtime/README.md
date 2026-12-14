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

Declare resources with `ToolPermission`. The runtime exposes `PermissionTarget`, `PermissionRequest` and `PermissionPolicy` for custom policies installed via `tools.registerPolicy()`. It rechecks the policy and targets before execution. A registry that previously had a policy blocks access during replacement.

For rules and interactive approval, install [@etsc/agent-permissions](../agent-permissions/README.md). The former `@etsc/agent-runtime/permissions` plugin and its implementation exports moved to that package. Update both the host dependencies and the plugin name in your profile.
