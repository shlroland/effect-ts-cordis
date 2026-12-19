import { Brand, Clock, Effect, Queue, Ref, Schema } from "effect"
import { SecureRandom } from "effect/crypto"

export type PendingMessageId = string & Brand.Brand<"PendingMessageId">

export const PendingMessageId = Brand.nominal<PendingMessageId>()

export const InboxTarget = Schema.Literals(["next-turn", "next-step"])
export type InboxTarget = typeof InboxTarget.Type

export const PendingMessage = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()).pipe(Schema.fromBrand("PendingMessageId", PendingMessageId)),
  text: Schema.String,
  target: InboxTarget,
  createdAt: Schema.Number
})
export type PendingMessage = typeof PendingMessage.Type

export interface Inbox {
  readonly list: Effect.Effect<ReadonlyArray<PendingMessage>>
  readonly enqueue: (text: string, target: InboxTarget) => Effect.Effect<PendingMessage>
  readonly move: (id: PendingMessageId, target: InboxTarget) => Effect.Effect<boolean>
  readonly update: (id: PendingMessageId, text: string) => Effect.Effect<boolean>
  readonly remove: (id: PendingMessageId) => Effect.Effect<PendingMessage | undefined>
  readonly claim: (target: InboxTarget, mode?: "one" | "all") => Effect.Effect<ReadonlyArray<PendingMessage>>
  readonly clear: (target?: InboxTarget) => Effect.Effect<ReadonlyArray<PendingMessage>>
  /** Wait for a change notification, then read or claim from the latest state. */
  readonly awaitChange: Effect.Effect<void>
}

export const makeInbox: Effect.Effect<Inbox> = Effect.gen(function*() {
  const random = yield* SecureRandom.SecureRandom
  const pending = yield* Ref.make<ReadonlyArray<PendingMessage>>([])
  const wakeup = yield* Queue.dropping<void>(1)

  const change = <A>(modify: (messages: ReadonlyArray<PendingMessage>) => [A, ReadonlyArray<PendingMessage>]) =>
    Ref.modify(pending, modify).pipe(
      Effect.tap(() => Queue.offer(wakeup, undefined)),
      Effect.uninterruptible
    )

  return {
    list: Ref.get(pending).pipe(Effect.map((messages) => [...messages])),
    enqueue: Effect.fnUntraced(function*(text, target) {
      const message: PendingMessage = Object.freeze({
        id: PendingMessageId(yield* random.uuidV4()),
        text,
        target,
        createdAt: yield* Clock.currentTimeMillis
      })
      return yield* change((messages) => [message, [...messages, message]])
    }),
    move: (id, target) =>
      change((messages) => {
        const message = messages.find((message) => message.id === id)
        if (message === undefined) return [false, messages]
        if (message.target === target) return [true, messages]
        return [true, [...messages.filter((message) => message.id !== id), Object.freeze({ ...message, target })]]
      }),
    update: (id, text) =>
      change((messages) => {
        const index = messages.findIndex((message) => message.id === id)
        if (index === -1) return [false, messages]
        return [
          true,
          messages.map((message, position) => position === index ? Object.freeze({ ...message, text }) : message)
        ]
      }),
    remove: (id) =>
      change((
        messages
      ) => [messages.find((message) => message.id === id), messages.filter((message) => message.id !== id)]),
    claim: (target, mode = "one") =>
      Ref.modify(pending, (messages) => {
        const matches = messages.filter((message) => message.target === target)
        const claimed = mode === "one" ? matches.slice(0, 1) : matches
        const ids = new Set(claimed.map((message) => message.id))
        return [claimed, messages.filter((message) => !ids.has(message.id))]
      }),
    clear: (target) =>
      change((messages) =>
        target === undefined
          ? [[...messages], []]
          : [
            messages.filter((message) => message.target === target),
            messages.filter((message) => message.target !== target)
          ]
      ),
    awaitChange: Queue.take(wakeup)
  } satisfies Inbox
}).pipe(Effect.provide(SecureRandom.layerWebCrypto))
