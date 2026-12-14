# @etsc/agent-headless

Observe an existing Agent from a trusted, in-process Effect host. The Agent's owner controls its lifetime. Each call to `attach` registers a separate subscription in the caller's Scope.

## Live output

```ts
import { attach } from "@etsc/agent-headless"
import type { Agent } from "@etsc/agent-runtime"
import { Effect, Stream } from "effect"

export const observe = (agent: Agent) =>
  Effect.scoped(Effect.gen(function*() {
    const connection = yield* attach(agent)
    yield* Effect.log(connection.initial.sessionId)
    yield* Stream.runForEach(connection.events, (event) => Effect.log(event.text))
  }))
```

To start a task yourself, await `attach(agent)` before `agent.submit(text)`. Consume the stream concurrently and use `submission.await` for the final answer. The stream spans turns and ends when the Agent closes. Finishing a turn does not guarantee that a UI has rendered every buffered event.

- `initial` contains the session ID, active turn, queued messages and committed history. Registration precedes the history read, so events buffer even before the consumer starts. A failed read releases the subscription.
- `events` yields nonempty `text-delta` events with `sessionId`, `turnId`, one-based `step`, `blockId` and `text`. Use `attach(agent, { includeReasoning: true })` to include `reasoning-delta` events and reasoning blocks in initial history. Distinguish blocks by turn, step, kind and block ID.
- Each stream has one reader. Scope cleanup releases that subscription and leaves the Agent running. Cancelling a turn leaves connections open. Agent disposal lets connected readers drain accepted events.
- `agents.create({ ...options, eventCapacity: 256 })` sets the per-subscriber buffer in events. The default is 256. Filtering happens after buffering. A slow reader gets `EventFeed.OverflowError` from `@etsc/event`. Reattach in a fresh scope and refresh the display.
- A late subscriber receives future output only. History and scheduling state are read separately. A message committed during attachment may overlap live deltas. H1 provides no atomic replay cursor, tool events or approval notifications.

## Snapshot only

`yield* snapshot(agent)` reads the current state without keeping a live subscription. It retains the full session history, including any recorded reasoning. Both APIs report `AgentError` for a disposed Agent and propagate history failures as `SessionError`. Neither requires the permissions plugin.
