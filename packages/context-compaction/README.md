# Context compaction

`@etsc/context-compaction` provides optional manual compaction and automatic model-step recovery for native Sessions. It uses the registered `Llm` provider. Session core owns committed summaries and their projection, so reopening a compressed Session does not require this plugin.

## Run the example

Run `bun examples/compaction/Run.ts` from the repository root. The example uses deterministic local model responses and prints a committed summary with the retained turn. It requires no API credentials.

## Mount and call

Include `contextCompactionPlugin(options)` alongside `llmPlugin()` in the application's Plugin graph. Obtain `ContextCompaction` from the launched registry.

Call `compact(session, request, budget)` on an idle Session. The request supplies the actual system messages and tool definitions for budget calculation. Conversation history is always read from the Session; other messages in the supplied request are not substituted for it. The returned outcome is `committed` or `skipped`. A busy Session or failed attempt returns `SessionError`.

Set `automatic` to a request budget to enable automatic compaction for native Sessions that use the plugin's Llm service. The plugin registers awaited model-step hooks for its activation scope. AgentLoop holds the turn permit while it waits for compaction and then uses the refreshed request. Applications continue to call `agent.send(text)`.

A TOML profile can enable it alongside the agent runtime and the session persistence plugin.

```toml
[[plugins]]
id = "compaction"
name = "@etsc/context-compaction"
[plugins.config]
provider = "deepseek"
model = "deepseek-flash"
summaryWindow = 16384
summaryOutputReserve = 2048
toolResultPreviewBytes = 384
intraTurn = true
[plugins.config.automatic]
contextWindow = 16384
outputReserve = 2048
```

## Share a token meter

`contextCompactionPlugin(options)` and the TOML entry register [TokenMeter](../token-meter/README.md) automatically. Other consumers can read that service from the Registry. Keep a single registration in the same realm.

If the application already supplies a meter, use `contextCompactionWithMeter` in the plugin graph alongside the existing `Llm` service.

```ts
import { contextCompactionWithMeter } from "@etsc/context-compaction"
import { Plugin } from "@etsc/core"
import { tokenMeterPlugin } from "@etsc/token-meter"

const plugins = Plugin.mergeAll(
  tokenMeterPlugin(),
  contextCompactionWithMeter({
    provider: "deepseek",
    model: "deepseek-flash",
    summaryWindow: 16384,
    summaryOutputReserve: 2048
  })
)
```

With this entry point, configure the estimator on `tokenMeterPlugin`. The same meter sizes conversation requests, summary requests, fragments and generated summaries. Compaction maps metering errors to `SessionError`.

Automatic checks use the previous reported input count when TokenMeter verifies the current request prefix. A skipped or failed compaction rechecks that prefix against the refreshed request. After a committed summary, both the proactive check and overflow retry size the rewritten input from scratch. The summary request and both sides of the size reduction check always use full estimates.

## Preview older tool results

To enable pruning, set `toolResultPreviewBytes = 384` under the compaction plugin's `[plugins.config]` table **before** `[plugins.config.automatic]`. In code, pass `toolResultPreviewBytes: 384` alongside `automatic`. Omitting the option disables pruning. The byte limit includes the omission marker. The minimum of 81 bytes allows the marker and one four-byte character at each end.

Above 90% of available input, the plugin tries older groups first and prioritizes larger results within a group. It keeps the newest complete group intact. It shortens successful strings and the output field of successful zero-exit `shell` results, preserving log paths and exit metadata. Failures, unknown objects and unpaired calls stay intact. It remeasures after each candidate and skips summarization if the projected request fits the proactive threshold. A provider overflow can also trigger pruning within the existing one-retry limit.

Only the model-facing projection changes. The live plugin reuses previews by Session, history segment and record sequence. Reopening a Session reconstructs the projection from original records. The host can recover the original result from `session.history`. The model can use an existing readable log path where available. Pruning never re-executes a tool or creates a new file. If protected content alone exceeds capacity, the step can still fail.

Run `bun examples/context-usage/Run.ts` for a deterministic comparison with pruning off and on. The 384-byte value is an example for that workload.

## Compact a long active turn

Set `intraTurn = true` in the plugin config alongside `automatic` to let a single turn outgrow the conversation window. With this option, previews apply only through the most recent successfully completed turn. Results from the active turn and any preceding interrupted or failed turns stay intact until summarized. This can require more summary calls. Without this option, previews can hide evidence in the middle of older results within the active turn. The plugin checks whether a whole-turn summary can meet the target. When a verified prefix raises the current estimate above the local estimate, the selector reserves the difference as extra room. It prefers the earliest eligible boundary that fits both the full summary allowance and that room. If none fits, it selects the eligible boundary with the most space. This adjustment only guides boundary selection. The rewritten input receives a fresh estimate. The latest complete step, the active turn's user messages (including steering), injected context and the configured recent turns remain visible. A parallel tool group stays together. Manual compaction continues to use settled turns only.

The summary model receives the previous summary and newly covered original records, including full tool outputs. Small summary windows can require many calls even with previews enabled. The 24-call example compares a 4,000-unit window with a 32,768-unit window using fixed model responses. Choose a window supported by the actual summary model.

Version 2 records identify the turn, step and prior turn coverage. The runtime validates these against the original log when committing and replaying. Readers that only support version 1 need an upgrade before opening Sessions containing version 2 records.

## Options

| Option                 | Meaning                                                              | Default                     |
| ---------------------- | -------------------------------------------------------------------- | --------------------------- |
| provider, model        | Registered summarization provider and model                          | Required                    |
| summaryWindow          | Summarization model's context window                                 | Required                    |
| summaryOutputReserve   | Output room reserved in each summary request                         | Required                    |
| summaryMaxOutputTokens | Provider output cap per direct summary, chunk or merge               | Provider default            |
| maxSummaryTokens       | Upper bound for a final summary, further limited by remaining budget | 4096                        |
| keepRecentTurns        | Recent settled turns excluded from the summary                       | 2                           |
| maxCalls               | Maximum summary model calls per logical operation                    | 32                          |
| timeoutMs              | Timeout for the complete operation                                   | 120000                      |
| estimate               | Estimate text and serialized request token costs                     | UTF-8 bytes ÷ 4, rounded up |
| toolResultPreviewBytes | UTF-8 limit per old output when automatic compaction is active       | Disabled                    |
| intraTurn              | Allow automatic compaction of completed steps in the current turn    | false                       |
| automatic              | Request budget for awaited automatic compaction                      | Disabled                    |

Use `yield* inputLimits(budget)` to inspect the available input, margin, proactive threshold and compaction target used by the plugin. The request budget requires `contextWindow` and `outputReserve`. `safetyMargin` defaults to 5% of the conversation window. Proactive compaction starts above 90% of available input capacity and aims below 75%. Summary requests separately reserve 5% of their model window.

To evaluate a catalog entry, call `yield* inputLimits(budget, { unit: meter.unit, model })` with the `Model.Info` for that request. In token mode the smaller of the host and model windows determines the default margin. The calculator subtracts the host output reserve and margin, then caps the result at `maxInputTokens` when declared. Both compaction thresholds use that final result. A budget with no room for input fails with `SessionError`.

The automatic check looks up the conversation model at the start of each step. Pruning and the single overflow retry use the same registration. Manual compaction also checks the conversation model when available. A host running only the summary provider can still compact with its explicit conversation budget. An unlisted model or a byte meter keeps the host budget. The calculator never substitutes `maxOutputTokens` for the host reserve.

Each compaction looks up the summary model separately and uses its input capacity for direct summaries, chunks and merges. The plugin checks the registrations again before committing. Replacing a provider during a step blocks dispatch to the replacement under the old budget. A new step reads the current catalog.

The default estimator divides UTF-8 bytes by four and rounds up. It can underestimate dense code, logs and multilingual text. Keep the safety margin and verify limits against provider usage. A custom estimator must account for both selected models. This version handles native textual history and JSON tool results; DSH message records are rejected.

An output reserve sets aside context space. Configure `summaryMaxOutputTokens` to request a provider-side limit on each summary call, and set `maxOutputTokens` on the Agent or turn to cap conversation requests. The corresponding provider must support the option. With a token meter, each explicit cap must fit its own output reserve. With a byte meter, the reserve is measured in bytes and the provider cap is still in tokens.

The summary prompt and output validation use the same local unit. With the default meter, a target of 1,024 estimated tokens permits up to 4,096 UTF-8 bytes of trimmed text. A custom byte counter with `unit: "bytes"` keeps the original byte limit. This applies to each chunk and the final merge. The `maxSummaryTokens` option caps this local estimate, while the provider may count reasoning tokens against its generation limit. A truncated or oversized summary fails before commit.

A host instrumenting `Llm.generate` can read `yield* SummaryBudget` from `@etsc/context-compaction` to inspect the current `unit`, `limit` and `stage` (`direct`, `chunk` or `merge`). The value is scoped to that call and defaults to `undefined` elsewhere.

## Compression and recovery

The model receives one cumulative summary plus retained history. A subsequent compaction includes the preceding summary in its input and replaces it with a new summary. Raw records remain available through `session.records` and the current raw conversation through `session.history`.

When the summary input exceeds its window, the plugin groups chronological turns, splits oversized text with turn identity, tool-call identifiers and text offsets, summarizes fitting batches, then merges those results. If the preceding summary occupies a whole batch by itself and already fits the output target, the plugin carries it into the first merge unchanged. Every generated summary must shrink and fit its assigned output budget. Intermediate summaries stay in memory. Only the final successful result is committed after validating the source Session, segment and log sequence.

Cancellation, stale snapshots and generation failure publish no partial summary. The operation releases its turn permit. Plugin unload interrupts active summary work. The final short commit uses the Session's existing append and persistence guarantees; completed commits are not rolled back by later cancellation.

Each logical model step gets at most one compaction operation and one context-overflow retry. An operation can make several bounded summary calls. Output-limit errors and failures after streamed content was emitted do not trigger transparent recovery. Existing tools and the current user message are not replayed by a model retry.

If the protected tail and fixed request content exceed the target budget, compaction fails. If no newer settled prefix is available, it skips. It never silently removes protected messages or repeatedly rewrites an unchanged coverage boundary.

## Verification

Run `bun test test/agent/compaction.test.ts test/agent/session-persistence.test.ts` for behavior and disk recovery tests. Run `bun run check` for the repository checks.
