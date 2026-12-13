---
name: compare-harness-agents
description: Compare the architecture and implementation of agent harnesses across pi, OpenCode, dsh, and Codex. Use when evaluating harness-agent designs, deciding what to adopt for effect-ts-cordis, reviewing an agent runtime, or asking for a cross-harness design comparison; run with these four targets by default without asking the user to restate them.
---

# Compare harness agents

Produce an evidence-backed comparison of the default harness set: `pi`, `opencode`, `dsh`, and `codex`. Treat the user’s request as the comparison topic when one is present; otherwise compare the full runtime design.

## Operating rules

- Do not ask the user to list the harnesses. The default set is fixed above.
- Do not assume similarly named projects are the right ones. Resolve each target from local repositories, project configuration, or the project’s official repository/documentation. If `dsh` cannot be identified confidently, report it as unresolved and continue with the other three.
- Prefer primary evidence in this order: checked-out source, tests and configuration, official repository/docs, then reputable secondary material.
- For changing facts, use current sources and record the source URL, commit/tag/version, and access date. Never present a remembered implementation detail as current fact.
- Separate observed facts, inferred design intent, and recommendations. Mark unknowns instead of filling gaps.
- Compare semantics and extension points, not only product features. Keep “agent” (model-facing worker) distinct from “harness” (runtime/orchestration shell).

## Default workflow

1. Identify the topic and scope from the request. If absent, use the dimensions in [comparison-matrix.md](references/comparison-matrix.md).
2. Discover local checkouts first. Search the workspace and configured repository locations for names or remotes matching each target. Inspect `AGENTS.md`, `README`, architecture docs, entrypoints, tests, and package manifests before broad source search.
3. Fill the same evidence template for every target. Use source links or file paths for each non-trivial claim. Do not compare one project from implementation details against another from marketing copy.
4. Trace one representative end-to-end path where useful: user input → model/tool loop → state/event persistence → approval/sandbox boundary → cancellation/retry → final output.
5. Normalize terminology before judging differences. In particular, map lifecycle, session, turn, task, tool call, plugin, extension, event, state, and cancellation to each project’s actual concepts.
6. Compare the four targets in a matrix, then synthesize the design consequences for this repository. Use the repository’s Effect-first architecture and `Instance`/`Fiber` naming constraints when making recommendations.
7. End with a short decision: adopt, adapt, defer, or reject for each relevant idea. Include confidence and the next source/code check needed for low-confidence conclusions.

## Output contract

Unless the user asks for another format, return:

1. **结论先行** — the main design recommendation in 3–6 sentences.
2. **对比矩阵** — rows are comparison dimensions; columns are `pi`, `opencode`, `dsh`, `codex`; use `未知` when evidence is missing.
3. **关键路径** — the most important lifecycle or control-flow differences, with evidence.
4. **对 effect-ts-cordis 的取舍** — concrete `adopt / adapt / defer / reject` decisions, respecting the architecture docs.
5. **证据与不确定性** — compact source list, versions/commits, and unresolved questions.

Do not produce a score or “winner” unless the user explicitly asks for one. A harness can be stronger on one dimension and weaker on another.

## Repository-specific guardrails

- Keep the distinction between Effect `Fiber` (concurrency) and Cordis `Instance` (plugin lifecycle).
- Prefer recommendations that preserve the existing Effect kernel → semantic engine → native surface → facade layering.
- Treat compatibility behavior as a separate facade concern; do not recommend moving it into the semantic engine without explicit evidence.
- When proposing code changes, cite the likely module boundary and identify lifecycle, cancellation, scope, and error-semantics consequences.

## Fast invocation

Interpret short requests such as these as complete instructions:

- “对比四个 harness 的插件/扩展模型”
- “看看 pi、opencode、dsh、codex 怎么做 session lifecycle”
- “按默认四个 agent 对比 tool approval 和 sandbox”
- “找出四者值得我们采用的设计”

Do not ask for the target list again. Ask a question only when the requested topic itself is materially ambiguous or when a missing private/local source is required to make a reliable claim.
