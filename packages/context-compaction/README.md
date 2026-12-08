# Context compaction

`@etsc/context-compaction` provides optional manual compaction and automatic model-step recovery for native Sessions. It uses the registered `Llm` provider. Session core owns committed summaries and their projection, so reopening a compressed Session does not require this plugin.

## Run the example

Run `bun examples/compaction/Run.ts` from the repository root. The example uses deterministic local model responses and prints a committed summary with the retained turn. It requires no API credentials.

## Mount and call

Include `contextCompactionPlugin(options)` alongside `llmPlugin()` in the application's Plugin graph. Obtain `ContextCompaction` from the launched registry.

Call `compact(session, request, budget)` on an idle Session. The request supplies the actual system messages and tool definitions for budget calculation. Conversation history is always read from the Session; other messages in the supplied request are not substituted for it. The returned outcome is `committed` or `skipped`. A busy Session or failed attempt returns `SessionError`.

Enable automatic compaction explicitly with `compaction.withAutomatic(loop.runTurn(options), budget)`. The wrapper installs a scoped capability consumed by AgentLoop while it holds the turn permit. It does not acquire that permit again. Mounting the plugin alone does not enable automatic compaction. Apply the wrapper where the AgentLoop effect executes; wrapping only a queue submission does not configure an already-running agent worker.

## Options

| Option               | Meaning                                                              | Default          |
| -------------------- | -------------------------------------------------------------------- | ---------------- |
| provider, model      | Registered summarization provider and model                          | Required         |
| summaryWindow        | Summarization model's context window                                 | Required         |
| summaryOutputReserve | Output room reserved in each summary request                         | Required         |
| maxSummaryTokens     | Upper bound for a final summary, further limited by remaining budget | 4096             |
| keepRecentTurns      | Settled turns retained verbatim, in addition to the active turn      | 2                |
| maxCalls             | Maximum summary model calls per logical operation                    | 32               |
| timeoutMs            | Timeout for the complete operation                                   | 120000           |
| estimate             | Estimate text and serialized request token costs                     | UTF-8 byte count |

The request budget requires `contextWindow` and `outputReserve`. `safetyMargin` defaults to 5% of the conversation window. Proactive compaction starts above 90% of available input capacity and aims below 75%. Summary requests separately reserve 5% of their model window.

The default estimator deliberately overestimates common text. It is a heuristic, not a provider tokenizer or a guarantee for arbitrary multimodal inputs. A custom estimator must account for both selected models. This version handles native textual history and JSON tool results; DSH message records are rejected.

Output reserves describe provider configuration. They do not change provider output limits through the current `Llm` interface. Configure matching limits on the registered providers. The plugin also checks summary length after generation and rejects a truncated or oversized response.

## Compression and recovery

The model receives one cumulative summary plus retained history. A subsequent compaction includes the preceding summary in its input and replaces it with a new summary. Raw records remain available through `session.records` and the current raw conversation through `session.history`.

When the summary input exceeds its window, the plugin groups chronological turns, splits oversized text with turn identity, tool-call identifiers and text offsets, summarizes fitting batches, then merges those results. Every summary must shrink and fit its assigned output budget. Intermediate summaries stay in memory. Only the final successful result is committed after validating the source Session, segment and log sequence.

Cancellation, stale snapshots and generation failure publish no partial summary. The operation releases its turn permit. Plugin unload interrupts active summary work. The final short commit uses the Session's existing append and persistence guarantees; completed commits are not rolled back by later cancellation.

Each logical model step gets at most one compaction operation and one context-overflow retry. An operation can make several bounded summary calls. Output-limit errors and failures after streamed content was emitted do not trigger transparent recovery. Existing tools and the current user message are not replayed by a model retry.

If the protected tail and fixed request content exceed the target budget, compaction fails. If no newer settled prefix is available, it skips. It never silently removes protected messages or repeatedly rewrites an unchanged coverage boundary.

## Verification

Run `bun test test/agent/compaction.test.ts test/agent/session-persistence.test.ts` for behavior and disk recovery tests. Run `bun run check` for the repository checks.
