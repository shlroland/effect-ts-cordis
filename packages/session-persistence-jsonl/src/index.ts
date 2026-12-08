import { Plugin } from "@etsc/core"
import { SessionPersistence } from "@etsc/session-persistence"
import { Schema } from "effect"
import { JsonlSessionPersistenceConfig, makeJsonlSessionPersistence } from "./JsonlSessionPersistence.ts"

export { JsonlSessionPersistenceConfig } from "./JsonlSessionPersistence.ts"

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.effect(SessionPersistence, function*() {
    const config = yield* Schema.decodeUnknownEffect(JsonlSessionPersistenceConfig)(entry.config)
    return yield* makeJsonlSessionPersistence(config)
  })

export const jsonlSessionPersistencePlugin = (config: JsonlSessionPersistenceConfig) => plugin({ config })
