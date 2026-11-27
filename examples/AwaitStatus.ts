import { Effect, Option, Schema, Stream } from "effect"
import * as Instance from "../packages/core/src/engine/Instance.ts"

class UnexpectedStatus extends Schema.TaggedError<UnexpectedStatus>()("UnexpectedStatus", {
  instance: Schema.String,
  expected: Instance.InstanceStatus,
  actual: Instance.InstanceStatus,
  waitReason: Schema.String
}) {}

export const awaitStatus = Effect.fnUntraced(function*(
  instance: Instance.Instance,
  target: Instance.InstanceStatus
) {
  const state = yield* instance.states.pipe(
    Stream.filter(({ status }) => status === target || status === "Failed" || status === "Disposed"),
    Stream.runHead,
    Effect.timeoutOption("5 seconds"),
    Effect.map(Option.flatten)
  )
  if (Option.isSome(state) && state.value.status === target) return

  return yield* new UnexpectedStatus({
    instance: instance.name,
    expected: target,
    actual: yield* instance.status,
    waitReason: Option.getOrElse(yield* instance.waitReason, () => "none")
  })
})
