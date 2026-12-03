import { Plugin } from "@etsc/core"
import { Effect, Ref, type Schema, Semaphore } from "effect"

export type ToolResult =
  | { readonly kind: "success"; readonly value: Schema.Json }
  | { readonly kind: "failure"; readonly message: string }

export type SessionEvent =
  | { readonly kind: "user"; readonly text: string }
  | { readonly kind: "tool-call"; readonly name: string; readonly input: Schema.Json }
  | { readonly kind: "tool-result"; readonly name: string; readonly result: ToolResult }
  | { readonly kind: "assistant"; readonly text: string }
  | { readonly kind: "turn-failed" }

const open = Effect.gen(function*() {
  const events = yield* Ref.make<ReadonlyArray<SessionEvent>>([])
  const turns = yield* Semaphore.make(1)
  return {
    history: Ref.get(events).pipe(Effect.map((history) => structuredClone(history))),
    append: (event: SessionEvent) => Ref.update(events, (history) => [...history, structuredClone(event)]),
    turns
  }
})

export const Sessions = Plugin.service<{ readonly open: typeof open }>("@etsc/agent-runtime/Sessions")

export const sessionsPlugin = Plugin.effect(Sessions, function*() {
  return { open }
})
