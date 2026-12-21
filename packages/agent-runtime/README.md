# @etsc/agent-runtime

Effect plugins for agents, model requests, system prompts, tools, and sessions. Install `@etsc/agent-runtime@alpha` with `@etsc/app-boot@alpha`, `@etsc/session-persistence@alpha`, and Effect `^4.2.1` to use the default runtime in an ETSC application.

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

## Select a model

Use the same `Model.Ref` for `Agents.create`, `AgentLoop.runTurn`, `Llm.generate` and `Llm.stream`. This replaces the separate `provider`, `model` and `reasoningEffort` request fields.

```ts
import { Agents, Llm, type LlmProvider, Model } from "@etsc/agent-runtime"
import { Effect } from "effect"

const start = Effect.fnUntraced(
  function*(llm: typeof Llm.Service, agents: typeof Agents.Service, provider: LlmProvider) {
    const model = Model.make({ providerId: "company", id: "internal-model", reasoningEffort: "high" })
    yield* llm.registerProvider(model.providerId, provider)
    return yield* agents.create({ model })
  }
)
```

`Model.make` accepts plain strings. Use `Model.Ref.make` with existing `Provider.Id` and `Model.Id` values so TypeScript can catch swapped IDs. The runtime resolves the route and passes the model ID and optional reasoning effort to its provider. Omit the effort to use the provider default.

`agents.create` captures a frozen copy of the selection as `agent.model`. Each turn uses that selection even if the caller later edits its input. The scope that created the agent owns its lifetime. A terminal or headless connection can close while the host keeps the agent running.

### Advertise models

Pass an optional catalog when registering the provider. For example, a host can populate a model picker from the same registration.

```ts
import { Llm, type LlmProvider, Model, Provider } from "@etsc/agent-runtime"
import { Effect } from "effect"

const register = Effect.fnUntraced(function*(llm: typeof Llm.Service, provider: LlmProvider) {
  const company = Provider.Id.make("company")
  yield* llm.registerProvider(company, provider, {
    models: [{ id: Model.Id.make("chat"), contextWindow: 32768, reasoningEfforts: ["high"] }]
  })
  return yield* llm.listModels(company)
})
```

Registration validates the catalog and freezes a copy. Invalid entries or duplicate IDs fail with `LlmError` and leave the route available for retry. Omitting `reasoningEfforts` means the choices are unknown. An empty array means the provider accepts no explicit effort.

`listModels` reads the current application's registration without calling the factory. Two-argument registrations return an empty catalog. Unknown or unloaded routes fail with `LlmError`. The provider decides whether to accept unlisted IDs. [Context compaction](../context-compaction/README.md) uses declared input limits when checking budgets.

Each registration owns a distinct frozen catalog, even when empty. A step hook can use `yield* step.pinCatalog` to inspect it and bind that step's attempts to the same registration. Direct callers can pass the returned snapshot as `expectedCatalog` on `LlmRequest` or as the second argument to `listModels`. Keep the original object when wrapping the service. If the route changes, dispatch fails with `LlmError` before calling the replacement factory. An unguarded stream still resolves the route when consumed. The snapshot stays out of provider payloads and usage fingerprints.

### Set an output limit

Register with `{ supportsMaxOutputTokens: true }` when the provider implements a per-request output cap. Its factory receives `options.maxOutputTokens` and maps it to the provider's request field. The capability also works without a catalog.

Pass `maxOutputTokens` to `llm.generate`, `llm.stream`, `AgentLoop.runTurn` or `agents.create`. An Agent or turn uses the value on each model request, including subsequent tool steps and retries. The runtime rejects invalid values and values above a declared model ceiling before invoking the factory. Omit the option to use the provider's defaults. The cap stays out of input usage fingerprints.

## Live output

Each Agent owns a scoped event feed. `yield* agent.events.subscribe` registers one reader immediately. It receives future `RuntimeEvent` values across turns, including scheduling updates, claimed inputs, text and reasoning deltas, committed turn boundaries, tool calls and assistant messages. A failed boundary write emits `turn-error`. Correlate tools by `turnId`, `step` and `callId`. The submitter's `withOutput` callback still runs. Use one output path per view to avoid duplicate rendering.

Use [@etsc/agent-headless](../agent-headless/README.md) for a connection with an initial snapshot and opt-in reasoning. Set `eventCapacity` when creating the Agent to change the per-reader buffer from its default of 256 events. A stalled reader fails independently. The feed never writes deltas to the session log.

Use `agent.stateSnapshot` to read the inbox, active turn and scheduling version together. Native sessions expose `session.timeline.snapshot` with the projected history, current step, pending tools and a position in the current history segment. Native commit notifications carry the position after the write. A successful revert emits `history-changed` even if the record sequence stays unchanged. The DSH session adapter omits the timeline.

For UI actions, pass the displayed turn ID to `agent.steer(text, { expectedTurnId })` and `agent.inbox.move(id, "next-step", { expectedTurnId })`. The driver checks the ID and updates the queue under the same permit. Omitting the options targets whichever turn is accepting input at execution time. Use `agent.cancelTurn(turnId)` to cancel a specific turn.

## Public hooks

Importing the runtime brings `ToolEvents` and `AgentLoopEvents` into the default event map. Use `yield* Events.Events` inside a plugin or `launched.events` in a host. Both local interfaces remain available for explicitly typed listeners.

```ts
import { AgentEvents, ToolEvents } from "@etsc/agent-runtime"
import { Effect } from "effect"

const registerHooks = Effect.gen(function*() {
  yield* launched.events.on(AgentEvents.PreStep, (step) => Effect.log(step.session.id))
  yield* launched.events.on(ToolEvents.PreExecute, (call) => Effect.log(call.name))
})
```

`ToolEvents.PreExecute` receives a tool call and may fail with `ToolError`. `AgentEvents.PreStep` receives the model step. `AgentEvents.FinishStep` receives the committed step before steering and accepts the first decision to continue or end. `AgentEvents.RequestError` receives the step and the request error. The original string keys still work.

The optional `@etsc/agent-permissions` package contributes its own approval and decision events. See [public plugin hooks](../event/README.md#public-plugin-hooks) for declaration and scope rules.

## Repeat tool reminders

The optional `repeat-tool-reminder` plugin warns the model when consecutive calls keep returning the same result. It adds advice to the next model request without making an extra LLM call. Tools still run, and the turn stays open. Set `maxSteps` on `AgentLoop.runTurn` if you also need a hard step limit.

### Enable the plugin

Add this block to the `profile.toml` that loads the runtime and session persistence plugins above.

```toml
[[plugins]]
id = "repeat-tool-reminder"
name = "@etsc/agent-runtime/repeat-tool-reminder"
config = { thresholds = [3, 5, 8] }
```

For a TypeScript app, include the plugin in the same composition as the runtime. This example uses custom thresholds and in-memory sessions.

```ts
import { memorySessionPersistencePlugin, plugin as runtime, repeatToolReminderPlugin } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"

export const app = Plugin.mergeAll(
  memorySessionPersistencePlugin(),
  runtime(),
  repeatToolReminderPlugin({ thresholds: [2, 4, 6] })
)
```

Omit `thresholds` to use the defaults below. The plugin accepts a nonempty list of integers of at least 2, removes duplicates and sorts the values in ascending order. The position of each threshold determines the advice.

| Default count | Advice for the model                                       |
| ------------- | ---------------------------------------------------------- |
| 3             | Check whether the existing result is enough.               |
| 5             | Try another approach or explain the blocker.               |
| 8             | Review the repeated calls and ask for guidance if blocked. |

### How detection works

1. Before a new model step, the plugin's `ContextMessages` provider scans backward from the most recent completed call in visible session history. It skips context messages and pairs results with calls by ID within each assistant message. Parallel calls count in declaration order, even when they finish out of order.
2. The scan counts consecutive matches on tool name, arguments and result. Effect's `Equal.equals` compares JSON values structurally. Object key order and call IDs can differ. Array order, string contents, success values and failure messages must match.
3. The provider compares the count before and after the latest batch. If the batch crossed several thresholds, it adds one notice for the highest one crossed. Refreshing the same request reuses committed context. After the last threshold, the same run produces no further reminders.

For example, if `read("a.ts")` returns the same text four times, the third call triggers a reminder and the fourth adds none. If the fifth read returns new text, its count starts at one. A different tool, different arguments or a new user message (including steering) also starts a new run.

The count comes from visible history, so compaction can shorten it. Polling an unchanged job can trigger a reminder. Alternating calls such as `read → test → read → test` do not count as consecutive repeats.

See the [plugin implementation](src/RepeatToolReminder.ts) and [behavior tests](../../test/agent/repeat-tool-reminder.test.ts).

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

A tool that depends on a scoped resource can set `ToolPermission.unavailable` to an effect that waits for withdrawal and fails with a `ToolError`. The runtime interrupts the pending approval or running handler when that effect fails.

For rules and interactive approval, install [@etsc/agent-permissions](../agent-permissions/README.md). The former `@etsc/agent-runtime/permissions` plugin and its implementation exports moved to that package. Update both the host dependencies and the plugin name in your profile.

## Provider usage

Native Sessions store optional `usage` on the completed assistant event in the same write. It contains the reported input and output token fields, the history segment ID, the normalized input message count and a SHA-256 digest of the request prefix. Missing counts stay absent. The digest includes the provider, model, reasoning effort and tool definitions. It is computed before each streaming attempt, including retries.

A model-step listener can pass `step.request` and `step.previousUsage` to [TokenMeter](../token-meter/README.md). Refreshing the request updates both from the same projected history. The runtime records usage independently of the meter. Adapters without a native segment ID omit usage.

## Prompt sources

The native runtime exposes `step.sources` to model-step hooks. The system renderer records section offsets in the assembled string. Context providers and the Session projection identify injected text and the current summary during prompt construction. These associations use the actual message and part objects for that request. They stay out of the serialized model input, prefix digest and Session log.

Use the current `step.sources` after `step.refreshRequest`. Refresh reuses the rendered system prompt and rebuilds the text associations for the new projection. See [input analysis](../token-meter/README.md#inspect-the-input).
