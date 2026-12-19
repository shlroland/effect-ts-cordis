import type { Agent, PermissionRequest } from "@etsc/agent-runtime"
import { Effect, type Scope, Stream } from "effect"

export type ApprovalDecision = "allow-once" | "allow-session" | "reject"
export interface PendingApproval extends PermissionRequest {
  readonly id: string
  readonly sessionId: string
}

/** A trusted host can supply the optional Approval service without installing it in every consumer. */
export interface ApprovalSource {
  readonly pending: Effect.Effect<ReadonlyArray<PermissionRequest & { readonly id: string }>>
  readonly changes: (sessionId: string) => Effect.Effect<Stream.Stream<void>, never, Scope.Scope>
  readonly respond: (
    reply: { readonly sessionId: string; readonly id: string; readonly decision: ApprovalDecision }
  ) => Effect.Effect<boolean>
  readonly cancel: (key: { readonly sessionId: string; readonly id: string }) => Effect.Effect<boolean>
}

export interface Approvals {
  readonly initial: ReadonlyArray<PendingApproval>
  readonly pending: Effect.Effect<ReadonlyArray<PendingApproval>>
  readonly respond: (id: string, decision: ApprovalDecision) => Effect.Effect<boolean>
  readonly cancel: (id: string) => Effect.Effect<boolean>
}

export const watchApprovals = Effect.fnUntraced(function*(agent: Agent, source: ApprovalSource) {
  const sessionId = agent.id
  const scope = yield* Effect.scope
  const signals = yield* source.changes(sessionId)
  const open = Effect.suspend(() =>
    scope.state._tag === "Closed"
      ? Effect.succeed(false)
      : Effect.isSuccess(agent.stateSnapshot)
  )
  const pending = Effect.gen(function*() {
    if (!(yield* open)) return []
    const requests = yield* source.pending
    return requests.filter((request): request is PendingApproval => request.sessionId === sessionId)
  })
  const answer = (action: () => Effect.Effect<boolean>) =>
    Effect.flatMap(open, (active) => active ? action() : Effect.succeed(false))
  const approvals: Approvals = {
    initial: yield* pending,
    pending,
    respond: (id, decision) => answer(() => source.respond({ id, decision, sessionId })),
    cancel: (id) => answer(() => source.cancel({ id, sessionId }))
  }
  const changes = Stream.map(signals, () => ({ kind: "approvals-changed", sessionId } as const))
  return { approvals, changes }
})
