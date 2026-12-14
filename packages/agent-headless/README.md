# @etsc/agent-headless

Read an existing agent from an Effect host. The host retains ownership of the agent and its scope.

```ts
import { snapshot } from "@etsc/agent-headless"

const { sessionId, activeTurn, inbox, history } = yield* snapshot(agent)
```

The driver publishes the active turn and queued messages together. The helper then reads the session's committed history. A turn can advance between the two reads. The snapshot is for display and carries no authorization or replay guarantees.

Reading a disposed agent fails with `AgentError`. History errors propagate as `SessionError`. This package works without the permissions plugin. Live event streaming and approval integration are planned separately.
