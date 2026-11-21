import { Brand, Ref } from "effect"

export type InstanceId = Brand.Brand<"InstanceId">

export const InstanceId = Brand.nominal<InstanceId>()

const nextInstanceSeq = Ref.makeUnsafe(0)

export const makeInstanceId = () => {
  const seq = Ref.getAndUpdate(nextInstanceSeq, (seq) => seq + 1)
  return InstanceId(seq)
}
