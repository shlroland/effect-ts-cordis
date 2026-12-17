import { Llm, LlmError, type LlmProvider, Model, Provider } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema, Stream } from "effect"
import { LanguageModel } from "effect/ai"

const Options = Schema.Struct({ route: Provider.Id.check(Schema.isTrimmed(), Schema.isNonEmpty()) })
const finish = { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } } as const

const provider: LlmProvider = (model, options) => {
  if (model !== "chat" && model !== "brief") {
    return Effect.fail(new LlmError({ message: `Unknown local model: ${model}` }))
  }
  const effort = options?.reasoningEffort
  if (effort !== undefined && (model !== "chat" || effort !== "high")) {
    return Effect.fail(new LlmError({ message: `Unsupported reasoning effort for ${model}` }))
  }
  return LanguageModel.make({
    generateText: () => Effect.succeed([{ type: "text", text: `summary ${model}` }, finish]),
    streamText: () =>
      Stream.make(
        { type: "text-delta", id: "reply", delta: `${model} ` },
        { type: "text-delta", id: "reply", delta: effort ?? "default" },
        finish
      )
  })
}

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const { route } = yield* Schema.decodeUnknownEffect(Options, { onExcessProperty: "error" })(entry.config)
    const llm = yield* Llm
    yield* llm.registerProvider(route, provider, {
      models: [{ id: Model.Id.make("chat"), reasoningEfforts: ["high"] }]
    })
  }).pipe(Plugin.requires([Llm]))
