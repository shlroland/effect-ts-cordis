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

export const SystemPrompt = Plugin.service<{
  readonly register: (section: PromptSection) => Effect.Effect<void, SystemPromptError, Scope.Scope>
  readonly assemble: (context?: PromptContext) => Effect.Effect<string, SystemPromptError>
}>("@etsc/agent-runtime/SystemPrompt")

const Config = Schema.Struct({ systemPrompt: Schema.optional(Schema.String) })

export const systemPromptPlugin = (config: unknown = {}) =>
  Plugin.effect(SystemPrompt, function*() {
    const { systemPrompt } = yield* Schema.decodeUnknownEffect(Config)(config)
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
        const ordered = [...sections.values()].sort((a, b) => a.order - b.order)
        const text = yield* Effect.forEach(ordered, (section) =>
          typeof section.text === "string" ? Effect.succeed(section.text) : section.text(context))
        return [systemPrompt ?? "", ...text].map((part) =>
          part.trim()
        ).filter(Boolean).join("\n\n")
      })
    }
  })
