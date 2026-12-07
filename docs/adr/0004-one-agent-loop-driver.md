# One AgentLoop driver, policies as switches

DSH, Pi, OpenCode, and Codex share one loop shape: admit input, call the model, run tool calls, and stop when the model requests no local tools and no higher-priority input is waiting. The differences are policies, not four architectures.

Native AgentLoop keeps one driver over `SessionManager`, `Tools`, and `Llm`. It does not grow a separate Pi, OpenCode, or Codex loop. The driver is an Effect inside the Instance Scope. The session log is the source of the next request. Inbox admission distinguishes `next-turn` from `next-step`. Tool fibers start as tool-call events arrive and settle under `uninterruptibleMask`. Interrupted work still appends the partial assistant message and unfinished tool results.

Two switches are enough to compare behavior: tool start (`on-call` or `after-message`) and input admission (`next-step`, `next-turn`, or later stream preemption). Compaction failure must not discard a completed answer. Retry the same step only before any output exists.

Session records are append-only within history segments. A revert creates a new segment inheriting the prefix before the target Turn and selects it as the current history. Earlier segments remain available. A persistent Inbox records edits, target changes, withdrawals, and claims as additional events.

The current Driver consumes `next-turn` messages and supports one-shot or streaming generation followed by serial tool execution. The implementation status and the semantics of steering, cancellation, withdrawal, and revert are in [AGENT-LOOP.md](../AGENT-LOOP.md).
