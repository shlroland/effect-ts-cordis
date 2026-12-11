import { Plugin } from "@etsc/core"
import { Effect, Schema, type Scope } from "effect"

export class SystemPromptError extends Schema.TaggedError<SystemPromptError>()("SystemPromptError", {
  message: Schema.String
}) {}

export interface PromptContext {
  readonly sessionId?: string
  readonly provider?: string
  readonly model?: string
}

export interface PromptSection {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: PromptContext) => Effect.Effect<string, SystemPromptError>)
}

export const SystemPrompt = Plugin.service("@etsc/agent-runtime/SystemPrompt")<{
  readonly register: (section: PromptSection) => Effect.Effect<void, SystemPromptError, Scope.Scope>
  readonly assemble: (context?: PromptContext) => Effect.Effect<string, SystemPromptError>
}>()

const Config = Schema.Struct({
  systemPrompt: Schema.optional(Schema.String),
  personaPrefix: Schema.optional(Schema.String),
  personaSuffix: Schema.optional(Schema.String)
})

const renderPersona = (field: "personaPrefix" | "personaSuffix", text: string, context: PromptContext) => {
  if (!text.includes("{{")) return Effect.succeed(text)
  return Effect.try({
    try: () => {
      const values = new Map([
        ["sessionId", context.sessionId],
        ["provider", context.provider],
        ["model", context.model]
      ])
      return text.replace(/\{\{(.*?)\}\}/gs, (reference, name: string) => {
        if (!values.has(name)) throw new Error(`unknown variable ${reference}`)
        const value = values.get(name)
        if (value === undefined) throw new Error(`no value for variable ${reference}`)
        return value
      })
    },
    catch: (cause) =>
      new SystemPromptError({ message: `${field}: ${cause instanceof Error ? cause.message : String(cause)}` })
  })
}

export const systemPromptPlugin = (config: unknown = {}) =>
  Plugin.effect(SystemPrompt, function*() {
    const { systemPrompt = "", personaPrefix = "", personaSuffix = "" } = yield* Schema.decodeUnknownEffect(Config)(
      config
    )
    const sections = new Map<string, PromptSection>()
    return {
      register: (section) =>
        Effect.acquireRelease(
          Effect.suspend(() => {
            const { name, order, text } = section
            if (sections.has(name)) {
              return Effect.fail(new SystemPromptError({ message: `Prompt section already registered: ${name}` }))
            }
            if (!Number.isFinite(order)) {
              return Effect.fail(new SystemPromptError({ message: `Invalid order for prompt section: ${name}` }))
            }
            sections.set(name, { name, order, text })
            return Effect.succeed(name)
          }),
          (name) => Effect.sync(() => sections.delete(name))
        ).pipe(Effect.asVoid),
      assemble: Effect.fnUntraced(function*(context: PromptContext = {}) {
        const prefix = yield* renderPersona("personaPrefix", personaPrefix, context)
        const suffix = yield* renderPersona("personaSuffix", personaSuffix, context)
        const ordered = [...sections.values()].sort((a, b) => a.order - b.order)
        const text = yield* Effect.forEach(ordered, (section) =>
          typeof section.text === "string" ? Effect.succeed(section.text) : section.text(context))
        return [prefix, systemPrompt, ...text, suffix].map((part) =>
          part.trim()
        ).filter(Boolean).join("\n\n")
      })
    }
  })
