import { Schema } from "effect"
import * as Provider from "./Provider.ts"

export const Id = Schema.String.pipe(Schema.brand("ModelId"))
export type Id = typeof Id.Type

export const Ref = Schema.Struct({
  providerId: Provider.Id,
  id: Id,
  /** Provider-defined effort. Omit to use the provider's default. */
  reasoningEffort: Schema.optionalKey(Schema.String)
})
export type Ref = typeof Ref.Type

/** Construct from plain strings. Use Ref.make when the IDs are already branded. */
export const make = Schema.decodeSync(Ref)
