import { Schema } from "effect"

/** The route registered with Llm in the current application. */
export const Id = Schema.String.pipe(Schema.brand("ProviderId"))
export type Id = typeof Id.Type
