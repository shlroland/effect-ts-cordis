# One AgentLoop driver, policies as switches

DSH, Pi, OpenCode, and Codex share one loop shape: admit input, call the model, run tool calls, and stop when the model requests no local tools and no higher-priority input is waiting. The differences are policies, not four architectures.

Native AgentLoop keeps one driver over `SessionManager`, `Tools`, and `Llm`. It does not grow a separate Pi, OpenCode, or Codex loop. The driver is an Effect inside the Instance Scope. The session log is the source of the next request. Inbox admission distinguishes `next-turn` from `next-step`. Tool fibers start as tool-call events arrive and settle under `uninterruptibleMask`. Interrupted work still appends the partial assistant message and unfinished tool results.

Two switches are enough to compare behavior: tool start (`on-call` or `after-message`) and input admission (`next-step`, `next-turn`, or later stream preemption). Compaction failure must not discard a completed answer. Retry the same step only before any output exists.

Session records are append-only within history segments. A revert creates a new segment inheriting the prefix before the target Turn and selects it as the current history. Earlier segments remain available. The Inbox holds pending input in memory. The loop adds a user message to the Session when it accepts the input.

The Driver accepts `next-turn` and `next-step` inputs. Calls marked `parallelSafe` can overlap. After the tools settle and the assistant message commits, `AgentEvents.FinishStep` lets plugins end or continue the Turn before the Driver takes steering input. The loop has no default step limit. An explicit `maxSteps` includes the final reply. See [AgentLoop](../AGENT-LOOP.md) for cancellation, withdrawal and revert semantics.
