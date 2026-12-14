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
    yield* Stream.runForEach(connection.events, (event) =>
      event.kind === "text-delta" ? Effect.log(event.text) : Effect.void)
  }))
```

To start a task yourself, await `attach(agent)` before `agent.submit(text)`. Consume the stream concurrently and use `submission.await` for the final answer. The stream spans turns and ends when the Agent closes. Finishing a turn does not guarantee that a UI has rendered every buffered event.

- `initial` contains the session ID, active turn, queued messages and committed history. Registration precedes the history read, so events buffer even before the consumer starts. A failed read releases the subscription.
- `events` yields nonempty `text-delta` events with `sessionId`, `turnId`, one-based `step`, `blockId` and `text`. Use `attach(agent, { includeReasoning: true })` to include `reasoning-delta` events and reasoning blocks in both initial history and committed assistant messages. Distinguish blocks by turn, step, kind and block ID.
- Each stream has one reader. Scope cleanup releases that subscription and leaves the Agent running. Cancelling a turn leaves connections open. Agent disposal lets connected readers drain accepted events.
- `agents.create({ ...options, eventCapacity: 256 })` sets the per-subscriber buffer in events. The default is 256. Filtering happens after buffering. A slow reader gets `EventFeed.OverflowError` from `@etsc/event`. Reattach in a fresh scope and refresh the display.
- A late subscriber receives future deltas and the complete message once committed. History and scheduling state are read separately. A message committed during attachment may overlap live deltas. Versioned replay and approval notifications are still planned.

## Tracking a turn

Every event carries a `sessionId`. Use the event's `kind` to select its payload.

- `state-changed` replaces the active turn and entire inbox. `input-claimed` associates the final queued text and `submissionId` with the receiving `turnId`. A `next-step` input joins an existing turn. The claim precedes persistence.
- `turn-started` and `turn-ended` follow successful session writes. A turn ends as `completed`, `failed` or `interrupted`. If either boundary cannot be written, `turn-error` reports the failed phase (`start` or `end`). Always await the submission to learn its outcome.
- Track each tool by `turnId`, `step` and `callId`. Parallel calls can interleave. A rejected call goes from `tool-queued` to a failed `tool-result` without `tool-started`. The next model step can still succeed.
- `assistant-committed` replaces provisional output for that turn and step. It carries the complete text, content blocks and status. Interrupted output can contain partial text. An incomplete message also carries a failure reason.

## Snapshot only

`yield* snapshot(agent)` reads the current state without keeping a live subscription. It retains the full session history, including any recorded reasoning. Both APIs report `AgentError` for a disposed Agent and propagate history failures as `SessionError`. Neither requires the permissions plugin.
