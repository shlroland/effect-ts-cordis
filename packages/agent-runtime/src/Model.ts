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

const TokenLimit = Schema.Int.check(Schema.isGreaterThan(0))
const Label = Schema.NonEmptyString.check(Schema.isTrimmed())

/** Static metadata supplied by one provider. Omitted limits are unknown. */
export const Info = Schema.Struct({
  id: Id.check(Schema.isNonEmpty(), Schema.isTrimmed()),
  name: Schema.optionalKey(Label),
  contextWindow: Schema.optionalKey(TokenLimit),
  maxInputTokens: Schema.optionalKey(TokenLimit),
  maxOutputTokens: Schema.optionalKey(TokenLimit),
  /** Omit when unknown. An empty list means no explicit effort is supported. */
  reasoningEfforts: Schema.optionalKey(Schema.UniqueArray(Label))
})
export type Info = typeof Info.Type

/** Models advertised by one provider. The provider may accept other IDs. */
export const Catalog = Schema.Array(Info).check(
  Schema.makeFilter((models) => {
    const seen = new Set<Id>()
    for (const [index, { id }] of models.entries()) {
      if (seen.has(id)) return { path: [index, "id"], issue: `Duplicate model ID "${id}"` }
      seen.add(id)
    }
  })
)
export type Catalog = typeof Catalog.Type
