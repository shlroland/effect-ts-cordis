import type { EventFeed } from "@etsc/event"
import { type Context, Deferred, Effect, Exit, Fiber, Schema, Scope, Semaphore, Stream, SubscriptionRef } from "effect"
import type { AgentLoop, RunTurnOptions } from "./AgentLoop.ts"
import { type Inbox, type InboxTarget, makeInbox, type PendingMessage, type PendingMessageId } from "./Inbox.ts"
import type { RuntimeEvent } from "./RuntimeEvent.ts"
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

export interface AgentState {
  readonly inbox: ReadonlyArray<PendingMessage>
  readonly activeTurn: TurnId | undefined
}

type VersionedState = AgentState & { readonly version: number }

interface TurnTarget {
  readonly expectedTurnId: TurnId
}

export interface AgentDriver {
  readonly stateSnapshot: Effect.Effect<VersionedState, AgentError>
  readonly inbox: Pick<Inbox, "list" | "update" | "remove"> & {
    readonly move: (id: PendingMessageId, target: InboxTarget, options?: TurnTarget) => Effect.Effect<boolean>
  }
  readonly activeTurn: Effect.Effect<TurnId | undefined>
  /** Current scheduling state followed by updates until the agent is disposed. */
  readonly observeState: Stream.Stream<AgentState>
  /** Request interruption of the matching active turn and wait for the Driver to settle it. */
  readonly cancelTurn: (id: TurnId) => Effect.Effect<boolean>
  readonly submit: (text: string) => Effect.Effect<AgentSubmission, AgentError>
  readonly steer: (text: string, options?: TurnTarget) => Effect.Effect<AgentSubmission, AgentError>
  readonly send: (text: string) => Effect.Effect<string, SendError>
}

interface Submission {
  readonly context: Context.Context<never>
  readonly reply: Deferred.Deferred<string, SendError>
}

export const makeAgentLoopDriver = Effect.fnUntraced(function*(
  scope: Scope.Scope,
  agentId: string,
  publisher: EventFeed.Publisher<RuntimeEvent>,
  runTurn: (
    turn: Required<Pick<RunTurnOptions, "text" | "turnId" | "takeSteering">>
  ) => Effect.Effect<string, RunTurnError>
): Effect.fn.Return<AgentDriver> {
  const inbox = yield* makeInbox
  const admission = yield* Semaphore.make(1)
  const state = yield* SubscriptionRef.make<VersionedState | undefined>(Object.freeze({
    version: 0,
    inbox: Object.freeze([]),
    activeTurn: undefined
  }))
  const submissions = new Map<PendingMessageId, Submission>()
  const closed = new AgentError({ message: `Agent ${agentId} is closed` })
  let active: {
    id: TurnId
    fiber: Fiber.Fiber<string, RunTurnError>
    settled: Deferred.Deferred<void>
    replies: Map<PendingMessageId, Submission["reply"]>
    acceptsSteering: boolean
  } | undefined

  // Read the inbox and turn together while holding admission.
  const publishState = Effect.gen(function*() {
    const previous = yield* SubscriptionRef.get(state)
    if (previous === undefined) return
    const messages = yield* inbox.list
    const activeTurn = active?.id
    if (
      previous.activeTurn === activeTurn && previous.inbox.length === messages.length &&
      messages.every((message, index) => message === previous.inbox[index])
    ) return previous.version
    const next = Object.freeze({ version: previous.version + 1, inbox: Object.freeze(messages), activeTurn })
    yield* SubscriptionRef.set(state, next)
    yield* publisher.publish(Object.freeze({ kind: "state-changed", sessionId: agentId, ...next }))
    return next.version
  })

  const claimed = (turnId: TurnId, message: PendingMessage, version: number) =>
    publisher.publish(Object.freeze({
      kind: "input-claimed",
      version,
      sessionId: agentId,
      turnId,
      submissionId: message.id,
      target: message.target,
      text: message.text
    }))

  // Check the view's target and enqueue under one permit so a late action cannot enter the next turn.
  const accepts = (target: InboxTarget, options?: TurnTarget) =>
    (options === undefined || active?.id === options.expectedTurnId) &&
    (target !== "next-step" || active?.acceptsSteering === true)

  // Update the Inbox and its submission metadata under the same permit.
  const submit = Effect.fnUntraced(
    function*(text: string, target: InboxTarget, options?: TurnTarget) {
      if (scope.state._tag === "Closed") return yield* closed
      if (!accepts(target, options)) {
        if (options) {
          return yield* new AgentError({ message: `Turn ${options.expectedTurnId} is not accepting steering` })
        }
        return yield* new AgentError({ message: `Agent ${agentId} has no turn accepting steering` })
      }
      const context = yield* Effect.context()
      const reply = yield* Deferred.make<string, SendError>()
      const { id } = yield* inbox.enqueue(text, target)
      submissions.set(id, { context, reply })
      yield* publishState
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
    yield* publishState
    if (submission !== undefined) {
      yield* Deferred.fail(submission.reply, new AgentError({ message: `Message ${id} was withdrawn` }))
    }
    return message
  })

  const stop = (turn: NonNullable<typeof active>) => {
    turn.acceptsSteering = false
    return Fiber.interrupt(turn.fiber).pipe(Effect.andThen(Deferred.await(turn.settled)))
  }

  const interruptSubmission = Effect.fnUntraced(function*(id: PendingMessageId) {
    const turn = yield* admission.withPermit(
      Effect.gen(function*() {
        if (active?.replies.has(id)) return active
        yield* withdraw(id)
      }).pipe(Effect.uninterruptible)
    )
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
      admission.withPermit(
        Effect.gen(function*() {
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
          const version = yield* publishState
          if (version !== undefined) { for (const message of messages) yield* claimed(id, message, version) }
          return messages.map(({ text }) => text)
        }).pipe(Effect.uninterruptible)
      )
    // The turn must not publish output until observers can associate its initiating input.
    const admitted = yield* Deferred.make<void>()
    const fiber = yield* Effect.forkIn(
      Deferred.await(admitted).pipe(
        Effect.andThen(runTurn({ text: message.text, turnId: id, takeSteering })),
        Effect.updateContext((_: Context.Context<never>) => submission.context)
      ),
      scope
    )
    const settled = yield* Deferred.make<void>()
    const turn = { id, fiber, settled, replies, acceptsSteering: true }
    active = turn
    const version = yield* publishState
    if (version !== undefined) yield* claimed(id, message, version)
    yield* Deferred.succeed(admitted, undefined)
    return turn
  })).pipe(Effect.uninterruptible)

  yield* Scope.addFinalizer(
    scope,
    admission.withPermit(Effect.gen(function*() {
      yield* inbox.clear()
      yield* Effect.forEach(submissions.values(), ({ reply }) => Deferred.fail(reply, closed), { discard: true })
      submissions.clear()
      yield* SubscriptionRef.set(state, undefined)
    }))
  )
  yield* Effect.forkIn(
    Effect.forever(Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const turn = yield* startNext
        if (turn === undefined) return yield* restore(inbox.awaitChange)
        const waited = yield* restore(Fiber.await(turn.fiber)).pipe(
          Effect.onInterrupt(() => Fiber.interrupt(turn.fiber)),
          Effect.exit
        )
        const exit = Exit.isSuccess(waited) ? waited.value : yield* Fiber.await(turn.fiber)
        yield* admission.withPermit(Effect.gen(function*() {
          active = undefined
          const discarded = yield* inbox.clear("next-step")
          yield* publishState
          for (const { id } of discarded) {
            const submission = submissions.get(id)
            submissions.delete(id)
            if (submission !== undefined) {
              yield* Deferred.fail(submission.reply, new AgentError({ message: `Turn ended before accepting ${id}` }))
            }
          }
          yield* Effect.forEach(turn.replies.values(), (reply) => Deferred.done(reply, exit), { discard: true })
          yield* Deferred.succeed(turn.settled, undefined)
        }))
      })
    )),
    scope
  )

  return {
    activeTurn: Effect.sync(() => active?.id),
    stateSnapshot: SubscriptionRef.get(state).pipe(
      Effect.flatMap((current) => current === undefined ? Effect.fail(closed) : Effect.succeed(current))
    ),
    observeState: SubscriptionRef.changes(state).pipe(
      Stream.takeWhile((snapshot) => snapshot !== undefined),
      Stream.map(({ inbox, activeTurn }) => Object.freeze({ inbox, activeTurn }))
    ),
    cancelTurn: (id) => Effect.suspend(() => active?.id === id ? Effect.as(stop(active), true) : Effect.succeed(false)),
    inbox: {
      list: inbox.list,
      update: (id, text) =>
        inbox.update(id, text).pipe(Effect.tap(() => publishState), Effect.uninterruptible, admission.withPermit),
      move: (id, target, options) =>
        admission.withPermit(
          Effect.suspend(() => accepts(target, options) ? inbox.move(id, target) : Effect.succeed(false)).pipe(
            Effect.tap(() => publishState),
            Effect.uninterruptible
          )
        ),
      remove: (id) => withdraw(id).pipe(admission.withPermit, Effect.uninterruptible)
    },
    submit: (text) => submit(text, "next-turn"),
    steer: (text, options) => submit(text, "next-step", options),
    send: (text) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const submission = yield* submit(text, "next-turn")
          return yield* restore(submission.await).pipe(Effect.onInterrupt(() => interruptSubmission(submission.id)))
        })
      )
  }
})
