# One AgentLoop driver, policies as switches

DSH, Pi, OpenCode, and Codex share one loop shape: admit input, call the model, run tool calls, and stop when the model requests no local tools and no higher-priority input is waiting. The differences are policies, not four architectures.

Native AgentLoop keeps one driver over `Sessions`, `Tools`, and `Llm`. It does not grow a separate Pi, OpenCode, or Codex loop. The driver is an Effect inside the Instance Scope. The session log is the source of the next request. Inbox admission distinguishes `next-turn` from `next-step`. Tool fibers start as tool-call events arrive and settle under `uninterruptibleMask`. Interrupted work still appends the partial assistant message and unfinished tool results.

Two switches are enough to compare behavior: tool start (`on-call` or `after-message`) and input admission (`next-step`, `next-turn`, or later stream preemption). Compaction failure must not discard a completed answer. Retry the same step only before any output exists.

The current `runTurn` is the first slice: one-shot generation and serial tool execution. It is not this target yet. The comparison and the target shape are in [AGENT-LOOP.md](../AGENT-LOOP.md).
