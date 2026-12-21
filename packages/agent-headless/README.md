# @etsc/agent-headless

Observe an existing Agent from a trusted, in-process Effect host. The Agent's owner controls its lifetime. Each call to `attach` registers a separate subscription in the caller's Scope.

## Getting started

An application that already owns an Agent needs `@etsc/agent-headless` and its Effect peer. The runnable examples also import the runtime and core to create the Agent.

```sh
bun add @etsc/agent-headless@alpha @etsc/agent-runtime@alpha @etsc/core@alpha 'effect@^4.2.1'
```

In a repository checkout, run the [two host examples](../../examples/agent-headless/README.md) from the root. They share a local model and an in-memory tool. The long-lived example uses the optional `@etsc/agent-permissions` plugin.

```sh
bun examples/agent-headless/OneShot.ts
bun examples/agent-headless/LongLived.ts
bun examples/agent-headless/LongLived.ts --reject
```

The command owns its Agent and waits for the reader to drain on shutdown. The application keeps the Agent alive across connections, reconnects during approval and asks a follow-up question in the same session. The sample suite has one simulated failure.

## Live output

```ts
import { attach } from "@etsc/agent-headless"
import type { Agent } from "@etsc/agent-runtime"
import { Effect, Stream } from "effect"

export const observe = (agent: Agent) =>
  Effect.scoped(Effect.gen(function*() {
    const connection = yield* attach(agent)
    yield* Effect.log(connection.initial.sessionId)
    yield* Stream.runForEach(
      connection.events,
      (event) => event.kind === "text-delta" ? Effect.log(event.text) : Effect.void
    )
  }))
```

To start a task yourself, await `attach(agent)` before `agent.submit(text)`. Consume the stream concurrently and use `submission.await` for the final answer. The stream spans turns and ends when the Agent closes. Finishing a turn does not guarantee that a UI has rendered every buffered event.

- `initial` contains the session ID, active turn, queued messages and committed history. Registration precedes the history read, so events buffer even before the consumer starts. A failed read releases the subscription.
- `events` yields nonempty `text-delta` events with `sessionId`, `turnId`, one-based `step`, `blockId` and `text`. Use `attach(agent, { includeReasoning: true })` to include `reasoning-delta` events and reasoning blocks in both initial history and committed assistant messages. Distinguish blocks by turn, step, kind and block ID.
- Each stream has one reader. Scope cleanup releases that subscription and leaves the Agent running. Cancelling a turn leaves connections open. Agent disposal lets connected readers drain accepted events.
- `agents.create({ ...options, eventCapacity: 256 })` sets the per-subscriber buffer in events. The default is 256. Filtering happens after buffering. Both `attach` and the live stream can fail with `EventFeed.OverflowError` from `@etsc/event`. Reattach in a fresh scope and refresh the display.
- A late subscriber receives future deltas and the complete message once committed. Deltas produced before registration are unavailable.

## Tracking a turn

Every event carries a `sessionId`. Use the event's `kind` to select its payload.

- `state-changed` replaces the active turn and entire inbox. `input-claimed` associates the final queued text and `submissionId` with the receiving `turnId`. A `next-step` input joins an existing turn. The claim precedes persistence.
- `turn-started` and `turn-ended` follow successful session writes. A turn ends as `completed`, `failed` or `interrupted`. If either boundary cannot be written, `turn-error` reports the failed phase (`start` or `end`). Always await the submission to learn its outcome.
- Track each tool by `turnId`, `step` and `callId`. Parallel calls can interleave. A rejected call goes from `tool-queued` to a failed `tool-result` without `tool-started`. The next model step can still succeed.
- `assistant-committed` replaces provisional output for that turn and step. It carries the complete text, content blocks and status. Interrupted output can contain partial text. An incomplete message also carries a failure reason.

## Interactive approvals

A trusted host can install `@etsc/agent-permissions` and enable `interactive = true`. Wait for the `Permission` service before accepting work. Pass the `Approval` service only to connections allowed to see commands and resource details.

```ts
import { attach } from "@etsc/agent-headless"
import { Approval, Permission } from "@etsc/agent-permissions"
import { Effect, Stream } from "effect"

// Inside the connection Scope, showPending updates the UI and returns immediately.
const observeApprovals = Effect.gen(function*() {
  yield* launched.registry.get(Permission)
  const approval = yield* launched.registry.get(Approval)
  const connection = yield* attach(agent, { approval })
  const approvals = connection.approvals!
  yield* showPending(approvals.initial)
  yield* Stream.runForEach(connection.events, (event) =>
    event.kind === "approvals-changed"
      ? approvals.pending.pipe(Effect.flatMap(showPending))
      : renderEvent(event))
})
```

Handle user input separately so the event reader can keep running. Call `yield* approvals.respond(id, decision)` with `"allow-once"`, `"allow-session"` or `"reject"`. Hide the session option when `onceOnly` is true. Use `yield* approvals.cancel(id)` to cancel one request. A stale, duplicate or wrong-session answer returns `false`. Refresh the list after a failed answer.

The connection binds the session ID. Requests without a turn or tool call ID can still belong to this session. Notifications carry no targets and may coalesce. Replace the displayed list from `pending` on each signal. Closing the connection releases its listeners and leaves unanswered requests available to other hosts until timeout or cancellation. Without the `approval` option, `connection.approvals` is absent and the stream omits approval notifications.

## Turn controls

Use the turn ID shown by the UI when the user acted. The driver checks it while holding the same permit used for queue changes.

- `agent.steer(text, { expectedTurnId })` submits input for the next step of that turn. A stale or closed turn fails with `AgentError`.
- `agent.inbox.move(id, "next-step", { expectedTurnId })` promotes queued input. A stale target returns `false` and leaves the queue unchanged.
- `agent.inbox.update(id, text)` and `agent.inbox.remove(id)` edit or withdraw unclaimed input. After the driver claims it, they return `false` and `undefined` respectively.
- `agent.cancelTurn(turnId)` waits for cleanup, including pending approvals for the turn. A stale ID returns `false`. Later queued turns continue.

## Reconnecting

Call `attach` again on a live Agent. After a restart, use `agents.create({ ...options, sessionId })` with the original persistence backend first. Restore the display from `initial` and then process the stream.

- `version` orders scheduling changes within one Agent lifetime. The inbox and active turn are read together. History has its own position and may advance between the two reads.
- With `recovery === "versioned"`, native sessions provide `position` (`segmentId` and `nextSeq`), `activeStep` and `pendingTools`. Each pending call has a `queued` or `started` status. The connection skips events covered by the corresponding snapshot. A sequence gap can represent records that have no live notification.
- On `history-changed`, clear provisional text and replace the history, position, active step and pending tools with `event.snapshot`. A refresh can cover several reverts. If the refresh fails, the stream reports `SessionError`.
- With `recovery === "unversioned"`, the DSH session adapter supports initial history and live output. It omits the native position, active step and pending tool list. History and live events may overlap during attachment.
- A restarted process recovers committed records. Queued submissions and pending approvals are in memory only. Check external changes before retrying an interrupted tool with an unknown outcome.

## Snapshot only

`yield* snapshot(agent)` reads the current state without keeping a live subscription. It retains the full session history, including any recorded reasoning. Both APIs report `AgentError` for a disposed Agent and propagate history failures as `SessionError`. Neither requires the permissions plugin.
