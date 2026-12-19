import { Plugin } from "@etsc/core"
import { Schema } from "effect"
import { bind, Environment, EnvironmentProvider, type Provider } from "./Environment.ts"
import { localProvider } from "./Local.ts"

export * from "./Environment.ts"

const required = Schema.optional(Schema.Array(Schema.Literals(["merged", "split"])))
const LocalOptions = Schema.Struct({
  id: Schema.optional(Schema.Literal("local")),
  provider: Schema.optional(Schema.Literal("local")),
  required
})
const ExternalOptions = Schema.Struct({
  id: Schema.NonEmptyString,
  provider: Schema.Literal("external"),
  required
})
const Options = Schema.Union([LocalOptions, ExternalOptions])
export type EnvironmentOptions = typeof Options.Type

export const providerPlugin = (provider: Provider) =>
  Plugin.effect(EnvironmentProvider, function*() {
    return provider
  })

export const environmentPlugin = (options: typeof LocalOptions.Type = {}) => {
  const config = Schema.decodeUnknownSync(LocalOptions)(options, { onExcessProperty: "error" })
  return Plugin.effect(Environment, function*() {
    return yield* bind(yield* localProvider, "local", config.required)
  })
}

export const externalEnvironmentPlugin = (id: string, modes: NonNullable<EnvironmentOptions["required"]> = []) => {
  const config = Schema.decodeUnknownSync(ExternalOptions)({ provider: "external", id, required: modes })
  return Plugin.effect(Environment, function*() {
    return yield* bind(yield* EnvironmentProvider, config.id, config.required)
  }).pipe(Plugin.requires([EnvironmentProvider]))
}

export function plugin(entry: { readonly config?: unknown }) {
  const config = Schema.decodeUnknownSync(Options)(
    entry.config === undefined ? {} : entry.config,
    { onExcessProperty: "error" }
  )
  return config.provider === "external"
    ? externalEnvironmentPlugin(config.id, config.required)
    : environmentPlugin(config)
}
