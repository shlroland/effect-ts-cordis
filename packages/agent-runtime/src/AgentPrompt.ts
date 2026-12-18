import type { Schema } from "effect"
import { Prompt } from "effect/ai"
import type { SessionEvent } from "./Session.ts"
import type { RenderedPrompt } from "./SystemPrompt.ts"

type TextSource = { readonly kind: "context"; readonly source: string } | { readonly kind: "summary" }

export interface PromptSources {
  readonly resultSeqs?: ReadonlyMap<Prompt.ToolResultPart, number>
  readonly parts: ReadonlyMap<Prompt.TextPart, TextSource>
  readonly system?: { readonly message: Prompt.SystemMessage; readonly sections: RenderedPrompt["sections"] }
}

type AssistantEvent = Extract<SessionEvent, { kind: "assistant" }>
type ToolResultEvent = Extract<SessionEvent, { kind: "tool-result" }>
const incompleteToolCall = "Tool call did not complete"

export function renderContextText(text: string) {
  const body = text.replace(/<(?=\/?context(?:\s|>))/g, "&lt;")
  return `<context>\n${body}\n</context>`
}

export function toPrompt(history: ReadonlyArray<SessionEvent>): Prompt.Prompt {
  return renderPrompt(history).prompt
}

export function renderPrompt(
  history: ReadonlyArray<SessionEvent>,
  summary?: SessionEvent,
  records?: ReadonlyMap<SessionEvent, number>,
  previews?: ReadonlyMap<number, Schema.Json>
) {
  const resultSeqs = new Map<Prompt.ToolResultPart, number>()
  const parts = new Map<Prompt.TextPart, TextSource>()
  const messages: Array<Prompt.Message> = []
  let userParts: Array<Prompt.TextPart> = []
  let assistant: AssistantEvent | undefined
  const results = new Map<string, ToolResultEvent>()

  function addContext({ source, text }: Extract<SessionEvent, { kind: "context" }>) {
    const part = Prompt.textPart({ text: renderContextText(text) })
    parts.set(part, { kind: "context", source })
    userParts.push(part)
  }

  function flushUser() {
    if (userParts.length === 0) return
    messages.push(Prompt.userMessage({ content: userParts }))
    userParts = []
  }

  function flushAssistant() {
    if (assistant === undefined) return
    const calls = assistant.calls ?? []
    const content: Array<Prompt.AssistantMessagePart> = []
    if (assistant.text.length > 0) content.push(Prompt.textPart({ text: assistant.text }))
    for (const { id, name, input } of calls) {
      content.push(Prompt.toolCallPart({ id, name, params: input, providerExecuted: false }))
    }
    if (content.length > 0) {
      flushUser()
      messages.push(Prompt.assistantMessage({ content }))
    }
    if (calls.length > 0) {
      messages.push(Prompt.toolMessage({
        content: calls.map(({ id, name }) => {
          const event = results.get(id)
          const result = event?.name === name ? event.result : undefined
          const seq = event && result?.kind === "success" ? records?.get(event) : undefined
          const preview = seq === undefined ? undefined : previews?.get(seq)
          const part = Prompt.toolResultPart({
            id,
            name,
            providerExecuted: false,
            isFailure: result?.kind !== "success",
            result: result?.kind === "success"
              ? preview === undefined ? result.value : preview
              : result?.message ?? incompleteToolCall
          })
          if (seq !== undefined) resultSeqs.set(part, seq)
          return part
        })
      }))
    }
    assistant = undefined
    results.clear()
  }

  for (const event of history) {
    switch (event.kind) {
      case "context-batch":
        flushAssistant()
        for (const message of event.messages) addContext(message)
        break
      case "context":
        flushAssistant()
        addContext(event)
        break
      case "user": {
        flushAssistant()
        const part = Prompt.textPart({ text: event.text })
        if (event === summary) parts.set(part, { kind: "summary" })
        userParts.push(part)
        break
      }
      case "assistant":
        flushAssistant()
        assistant = event
        break
      case "assistant-incomplete":
        break
      case "tool-result":
        if (event.id !== undefined) results.set(event.id, event)
        break
      case "turn-failed":
      case "turn-ended":
        flushAssistant()
        break
    }
  }
  flushAssistant()
  flushUser()
  return { prompt: Prompt.fromMessages(messages), parts, resultSeqs }
}
