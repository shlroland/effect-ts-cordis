import { Predicate } from "effect"

export const messageOf = (cause: unknown): string => Predicate.isError(cause) ? cause.message : String(cause)
