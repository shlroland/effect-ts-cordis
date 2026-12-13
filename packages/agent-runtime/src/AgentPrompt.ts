import { Prompt } from "effect/ai"
import type { SessionEvent } from "./Session.ts"

type AssistantEvent = Extract<SessionEvent, { kind: "assistant" }>
type ToolResultEvent = Extract<SessionEvent, { kind: "tool-result" }>
const incompleteToolCall = "Tool call did not complete"

function contextPart(text: string) {
  const body = text.replace(/<(?=\/?context(?:\s|>))/g, "&lt;")
  return Prompt.textPart({ text: `<context>\n${body}\n</context>` })
}

export function toPrompt(history: ReadonlyArray<SessionEvent>): Prompt.Prompt {
  const messages: Array<Prompt.Message> = []
  let userParts: Array<Prompt.TextPart> = []
  let assistant: AssistantEvent | undefined
  const results = new Map<string, ToolResultEvent>()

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
          return Prompt.toolResultPart({
            id,
            name,
            providerExecuted: false,
            isFailure: result?.kind !== "success",
            result: result?.kind === "success" ? result.value : result?.message ?? incompleteToolCall
          })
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
        for (const { text } of event.messages) userParts.push(contextPart(text))
        break
      case "context":
      case "user":
        flushAssistant()
        userParts.push(event.kind === "context" ? contextPart(event.text) : Prompt.textPart({ text: event.text }))
        break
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
  return Prompt.fromMessages(messages)
}
