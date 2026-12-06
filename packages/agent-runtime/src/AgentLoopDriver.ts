import { type Context, Deferred, Effect, Fiber, Schema, Scope, Semaphore } from "effect"
import type { AgentLoop, RunTurnOptions } from "./AgentLoop.ts"
import { type Inbox, type InboxTarget, makeInbox, type PendingMessageId } from "./Inbox.ts"
import { TurnId } from "./Session.ts"

export class AgentError extends Schema.TaggedError<AgentError>()("AgentError", {
  message: Schema.String
}) {}

type RunTurnError = Effect.Error<ReturnType<typeof AgentLoop.Service.runTurn>>
type SendError = AgentError | RunTurnError

export interface AgentSubmission {
  readonly id: PendingMessageId
  readonly await: Effect.Effect<string, SendError>
}

export interface AgentDriver {
  readonly inbox: Pick<Inbox, "list" | "update" | "move" | "remove">
  readonly activeTurn: Effect.Effect<TurnId | undefined>
  /** Request interruption of the matching active turn and wait for its fiber to settle. */
  readonly cancelTurn: (id: TurnId) => Effect.Effect<boolean>
  readonly submit: (text: string) => Effect.Effect<AgentSubmission, AgentError>
  readonly steer: (text: string) => Effect.Effect<AgentSubmission, AgentError>
  readonly send: (text: string) => Effect.Effect<string, SendError>
}

interface Submission {
  readonly context: Context.Context<never>
  readonly reply: Deferred.Deferred<string, SendError>
}

export const makeAgentLoopDriver = Effect.fnUntraced(function*(
  scope: Scope.Scope,
  agentId: string,
  runTurn: (
    turn: Required<Pick<RunTurnOptions, "text" | "turnId" | "takeSteering">>
  ) => Effect.Effect<string, RunTurnError>
): Effect.fn.Return<AgentDriver> {
  const inbox = yield* makeInbox
  const admission = yield* Semaphore.make(1)
  const submissions = new Map<PendingMessageId, Submission>()
  const closed = new AgentError({ message: `Agent ${agentId} is closed` })
  let active: {
    id: TurnId
    fiber: Fiber.Fiber<string, RunTurnError>
    replies: Map<PendingMessageId, Submission["reply"]>
    acceptsSteering: boolean
  } | undefined

  // Update the Inbox and its submission metadata under the same permit.
  const submit = Effect.fnUntraced(
    function*(text: string, target: InboxTarget) {
      if (scope.state._tag === "Closed") return yield* closed
      if (target === "next-step" && !active?.acceptsSteering) {
        return yield* new AgentError({ message: `Agent ${agentId} has no turn accepting steering` })
      }
      const context = yield* Effect.context()
      const reply = yield* Deferred.make<string, SendError>()
      const { id } = yield* inbox.enqueue(text, target)
      submissions.set(id, { context, reply })
      return { id, await: Deferred.await(reply) }
    },
    admission.withPermit,
    Effect.uninterruptible
  )

  const withdraw = Effect.fnUntraced(function*(id: PendingMessageId) {
    const message = yield* inbox.remove(id)
    if (message === undefined) return undefined
    const submission = submissions.get(id)
    submissions.delete(id)
    if (submission !== undefined) {
      yield* Deferred.fail(submission.reply, new AgentError({ message: `Message ${id} was withdrawn` }))
    }
    return message
  })

  const stop = (turn: NonNullable<typeof active>) => {
    turn.acceptsSteering = false
    return Fiber.interrupt(turn.fiber)
  }

  const interruptSubmission = Effect.fnUntraced(function*(id: PendingMessageId) {
    const turn = yield* admission.withPermit(Effect.gen(function*() {
      if (active?.replies.has(id)) return active
      yield* withdraw(id)
    }))
    if (turn !== undefined) yield* Effect.suspend(() => stop(turn))
  })

  const startNext = admission.withPermit(Effect.gen(function*() {
    if (scope.state._tag === "Closed") return undefined
    const [message] = yield* inbox.claim("next-turn")
    if (message === undefined) return undefined
    const submission = submissions.get(message.id)
    if (submission === undefined) return yield* Effect.die(`Missing submission for message ${message.id}`)
    submissions.delete(message.id)
    const id = TurnId.make(message.id)
    const replies = new Map([[message.id, submission.reply]])
    const takeSteering = (finishing: boolean) =>
      admission.withPermit(Effect.gen(function*() {
        const turn = active
        if (turn?.id !== id || !turn.acceptsSteering) return []
        const messages = yield* inbox.claim("next-step", "all")
        if (finishing && messages.length === 0) turn.acceptsSteering = false
        for (const message of messages) {
          const submission = submissions.get(message.id)
          if (submission === undefined) return yield* Effect.die(`Missing submission for message ${message.id}`)
          submissions.delete(message.id)
          replies.set(message.id, submission.reply)
        }
        return messages.map(({ text }) => text)
      }))
    const fiber = yield* Effect.forkIn(
      runTurn({ text: message.text, turnId: id, takeSteering }).pipe(
        Effect.updateContext((_: Context.Context<never>) => submission.context)
      ),
      scope
    )
    yield* Effect.sync(() => {
      active = { id, fiber, replies, acceptsSteering: true }
      fiber.addObserver((exit) => {
        active = undefined
        for (const reply of replies.values()) Deferred.doneUnsafe(reply, exit)
      })
    })
    return fiber
  })).pipe(Effect.uninterruptible)

  yield* Scope.addFinalizer(
    scope,
    admission.withPermit(Effect.gen(function*() {
      yield* inbox.clear()
      yield* Effect.forEach(submissions.values(), ({ reply }) => Deferred.fail(reply, closed), { discard: true })
      submissions.clear()
    }))
  )
  yield* Effect.forkIn(
    Effect.forever(Effect.gen(function*() {
      const turn = yield* startNext
      if (turn === undefined) yield* inbox.awaitChange
      else {
        yield* Fiber.await(turn)
        yield* admission.withPermit(Effect.gen(function*() {
          for (const { id } of yield* inbox.clear("next-step")) {
            const submission = submissions.get(id)
            submissions.delete(id)
            if (submission !== undefined) {
              yield* Deferred.fail(submission.reply, new AgentError({ message: `Turn ended before accepting ${id}` }))
            }
          }
        })).pipe(Effect.uninterruptible)
      }
    })),
    scope
  )

  return {
    activeTurn: Effect.sync(() => active?.id),
    cancelTurn: (id) => Effect.suspend(() => active?.id === id ? Effect.as(stop(active), true) : Effect.succeed(false)),
    inbox: {
      list: inbox.list,
      update: inbox.update,
      move: (id, target) =>
        admission.withPermit(
          Effect.suspend(() =>
            target === "next-step" && !active?.acceptsSteering ? Effect.succeed(false) : inbox.move(id, target)
          )
        ),
      remove: (id) => withdraw(id).pipe(admission.withPermit, Effect.uninterruptible)
    },
    submit: (text) => submit(text, "next-turn"),
    steer: (text) => submit(text, "next-step"),
    send: (text) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const submission = yield* submit(text, "next-turn")
          return yield* restore(submission.await).pipe(Effect.onInterrupt(() => interruptSubmission(submission.id)))
        })
      )
  }
})
