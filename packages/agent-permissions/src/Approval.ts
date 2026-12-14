import type { PermissionRequest } from "@etsc/agent-runtime"
import { Events, Plugin } from "@etsc/core"
import * as Uuid from "@etsc/shared/Uuid"
import { Deferred, Effect, Exit, Option, Schema } from "effect"

export const ApprovalDecision = Schema.Literals(["allow-once", "allow-session", "reject"])
export type ApprovalDecision = typeof ApprovalDecision.Type
type Outcome = ApprovalDecision | "cancelled" | "unavailable" | "timeout"
interface ApprovalKey {
  readonly id: string
  readonly sessionId?: string
}
export interface ApprovalRequest extends PermissionRequest {
  readonly id: string
}

export interface PermissionEvents {
  readonly "etsc/approval/requested": Events.EventSpec<ApprovalRequest, never>
  readonly "etsc/approval/resolved": Events.EventSpec<ApprovalKey & { readonly outcome: Outcome }, never>
  readonly "etsc/permission/decision": Events.EventSpec<
    Omit<PermissionRequest, "targets" | "onceOnly"> & {
      readonly actions: ReadonlyArray<string>
      readonly outcome: Outcome | "allow" | "deny" | "session"
    },
    never
  >
}

export const Approval = Plugin.service("@etsc/agent-permissions/Approval")<{
  readonly request: (request: PermissionRequest) => Effect.Effect<Outcome>
  readonly pending: Effect.Effect<ReadonlyArray<ApprovalRequest>>
  readonly respond: (reply: ApprovalKey & { readonly decision: ApprovalDecision }) => Effect.Effect<boolean>
  readonly cancel: (key: ApprovalKey) => Effect.Effect<boolean>
}>()

interface Pending {
  readonly request: ApprovalRequest
  readonly result: Deferred.Deferred<Outcome>
}

const valid = Schema.is(ApprovalDecision)

export const approvalPlugin = (interactive: boolean, timeoutMs: number) =>
  Plugin.effect(Approval, function*() {
    const events = yield* Events.as<PermissionEvents>()
    const waiting = new Map<string, Pending>()
    let closed = false

    const settle = ({ id, sessionId }: ApprovalKey, outcome: Outcome) =>
      Effect.sync(() => {
        const entry = waiting.get(id)
        if (!entry || entry.request.sessionId !== sessionId) return false
        if (outcome === "allow-session" && (!sessionId || entry.request.onceOnly)) return false
        waiting.delete(id)
        return Deferred.doneUnsafe(entry.result, Effect.succeed(outcome))
      })

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true
        for (const { result } of waiting.values()) Deferred.doneUnsafe(result, Effect.succeed("cancelled"))
        waiting.clear()
      })
    )

    const request = Effect.fnUntraced(function*(input: PermissionRequest) {
      if (!interactive || closed) return "unavailable" as const
      const id = yield* Uuid.v4
      const result = yield* Deferred.make<Outcome>()
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          if (closed) return false
          waiting.set(id, { request: { ...input, id }, result })
          return true
        }),
        (registered) =>
          registered
            ? events.emit("etsc/approval/requested", structuredClone({ ...input, id })).pipe(
              Effect.andThen(Deferred.await(result)),
              Effect.timeoutOption(timeoutMs),
              Effect.map(Option.getOrElse(() => "timeout" as const))
            )
            : Effect.succeed("unavailable" as const),
        (registered, exit) => {
          if (!registered) return Effect.void
          waiting.delete(id)
          return events.emit("etsc/approval/resolved", {
            id,
            ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
            outcome: Exit.isSuccess(exit) ? exit.value : "cancelled"
          })
        }
      )
    })

    return Approval.of({
      request,
      pending: Effect.sync(() => Array.from(waiting.values(), ({ request }) => structuredClone(request))),
      respond: (reply) => valid(reply.decision) ? settle(reply, reply.decision) : Effect.succeed(false),
      cancel: (key) => settle(key, "cancelled")
    })
  })
