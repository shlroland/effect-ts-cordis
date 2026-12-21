import { Plugin } from "@etsc/core"
import { Effect, Equal, Schema } from "effect"
import { ContextMessages, type ContextPlan } from "./ContextMessages.ts"
import type { SessionEvent, ToolResult } from "./Session.ts"

const Config = Schema.Struct({
  thresholds: Schema.optionalKey(Schema.NonEmptyArray(Schema.Int.check(Schema.isGreaterThanOrEqualTo(2))))
})

export type RepeatToolReminderOptions = typeof Config.Type

// Results can finish out of order. Call IDs are scoped to a single assistant message.
function* recentCalls(history: ReadonlyArray<SessionEvent>) {
  const results = new Map<string, ToolResult>()
  let latest = true
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i]!
    if (event.kind === "context") continue
    if (event.kind === "tool-result" && event.id !== undefined) {
      results.set(event.id, event.result)
      continue
    }
    if (event.kind !== "assistant" || !event.calls?.length) return
    for (let j = event.calls.length - 1; j >= 0; j--) {
      const call = event.calls[j]!
      const result = results.get(call.id)
      if (!result) return
      yield { call, result, latest }
    }
    latest = false
    results.clear()
  }
}

function reminder(history: ReadonlyArray<SessionEvent>, thresholds: ReadonlyArray<number>) {
  const calls = recentCalls(history)
  const first = calls.next().value
  if (!first) return
  let count = 1
  let previous = 0
  for (const { call, result, latest } of calls) {
    if (
      call.name !== first.call.name || !Equal.equals(call.input, first.call.input) ||
      !Equal.equals(result, first.result)
    ) break
    count++
    if (!latest && ++previous >= thresholds[thresholds.length - 1]!) return
  }
  const level = thresholds.findLastIndex((threshold) => previous < threshold && threshold <= count)
  if (level < 0) return
  const advice = level === 0
    ? "Check whether the existing result is enough before repeating the call."
    : level === 1
    ? "Try a different approach or explain what is blocking progress."
    : "Review the repeated calls before proceeding. If blocked, report the blocker and ask for guidance."
  return `Tool ${first.call.name} returned the same ${first.result.kind} for ${count} consecutive calls with identical arguments. ${advice}`
}

export const repeatToolReminderPlugin = (options: RepeatToolReminderOptions = {}) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(Config)(options)
    const thresholds = [...new Set(config.thresholds ?? [3, 5, 8])].sort((a, b) => a - b)
    const contexts = yield* ContextMessages
    yield* contexts.register({
      name: "repeat-tool-reminder",
      order: 100,
      plan: ({ history, inputs }) =>
        Effect.sync((): ContextPlan => {
          // A refresh reuses committed messages. Steering starts a new run of calls.
          const notice = inputs?.length === 0 ? reminder(history, thresholds) : undefined
          return { eligible: new Set(), entries: new Map(), ...(notice ? { notice } : {}) }
        })
    })
  }).pipe(Plugin.requires(ContextMessages))
