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
