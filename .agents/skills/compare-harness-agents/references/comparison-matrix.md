# Harness comparison matrix

Use only the rows relevant to the user’s question, but keep the same row names across all four targets.

| Dimension        | Questions to answer                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------ |
| Runtime boundary | What process owns the loop? What is the public API/CLI boundary?                           |
| Execution model  | How are turns, tasks, sessions, and nested work represented?                               |
| Model loop       | Where are prompt assembly, model calls, streaming, tool dispatch, and retries implemented? |
| State            | What is durable, in-memory, append-only, resumable, or derived?                            |
| Events           | What is emitted, subscribed to, intercepted, or replayed?                                  |
| Tools            | How are tools registered, described, invoked, timed out, and typed?                        |
| Approval         | Where are user approvals requested, represented, persisted, and cancelled?                 |
| Sandbox          | What boundary exists for filesystem, network, subprocess, and credentials?                 |
| Extensions       | What is the plugin/hook/command/MCP/skill model and its lifecycle?                         |
| Context          | How are system instructions, memories, artifacts, and compaction handled?                  |
| Concurrency      | How are cancellation, child work, backpressure, parallelism, and ownership modeled?        |
| Errors           | Which failures are recoverable, surfaced, retried, or fatal?                               |
| Observability    | What logs, traces, snapshots, and debugging views exist?                                   |
| Security         | What are the trust boundaries and capability grants?                                       |
| Testing          | Which contracts and integration paths are tested?                                          |
| Design trade-off | What is simpler, safer, more extensible, or more compatible—and at what cost?              |

For each cell, capture:

```text
Claim: one precise sentence
Evidence: file path + symbol, or URL + section
Status: observed | inferred | unknown
Version: commit/tag/date if applicable
Confidence: high | medium | low
```

When sources disagree, prefer executable behavior and tests over prose, then explain the discrepancy. When a target has multiple generations or modes, compare the current default path first and label variants explicitly.
