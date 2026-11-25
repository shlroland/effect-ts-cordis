import { Brand } from "effect"

export type InstanceId = number & Brand.Brand<"InstanceId">

export const InstanceId = Brand.nominal<InstanceId>()

let nextInstanceSeq = 0

/** Sync monotonic id — Cordis `fiber.uid` facade needs a plain number. */
export const makeInstanceId = (): InstanceId => {
  nextInstanceSeq += 1
  return InstanceId(nextInstanceSeq)
}
