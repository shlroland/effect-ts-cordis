import type { LlmRequest, PromptSources } from "@etsc/agent-runtime"
import { Prompt } from "effect/ai"
import { Base64 } from "effect/encoding"
import type { Source, UsageItem } from "./Breakdown.ts"

export interface Fragment {
  readonly source: Source
  readonly coverage: UsageItem["coverage"]
  readonly text: string
}

function content(part: Prompt.Part): string {
  switch (part.type) {
    case "text":
    case "reasoning":
      return part.text
    case "file": {
      const data = part.data instanceof Uint8Array ? Base64.encode(part.data) : part.data
      return [part.mediaType, part.fileName, data].join("\n")
    }
    case "tool-call":
      return [part.id, part.name, JSON.stringify(part.params)].join("\n")
    case "tool-result": {
      const output = part.modelOutput !== undefined
        ? part.modelOutput.map(content).join("\n")
        : typeof part.result === "string"
        ? part.result
        : JSON.stringify(part.result)
      return [part.id, output].join("\n")
    }
    case "tool-approval-request":
      return [part.approvalId, part.toolCallId].join("\n")
    case "tool-approval-response":
      return [part.approvalId, part.approved, part.reason].join("\n")
  }
}

/** Prefix identity uses the original request. Only local size estimates use this projection. */
export function project(
  request: LlmRequest,
  match: { readonly measured: number; readonly messageCount: number } | undefined,
  includePrefix: boolean,
  sources?: PromptSources
) {
  const { content: messages } = Prompt.make(request.prompt)
  const prefix = match && !messages.slice(match.messageCount).some((message) => message.role === "system")
    ? match
    : undefined
  const fragments: Array<Fragment> = []
  if (!prefix || includePrefix) {
    for (const { name, description, inputSchema } of request.tools ?? []) {
      fragments.push({
        source: { kind: "tool-definition", name },
        coverage: prefix ? "prefix" : "estimated",
        text: JSON.stringify({ name, description, inputSchema }) + "\n"
      })
    }
  }
  const start = prefix && !includePrefix ? prefix.messageCount : 0
  for (let messageIndex = start; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]!
    const coverage = !prefix ? "estimated" : messageIndex < prefix.messageCount ? "prefix" : "added"
    const add = (source: Source, text: string) => fragments.push({ source, coverage, text })
    add({ kind: "overhead" }, "\n" + message.role + ": ")
    if (message.role === "system") {
      const sections = sources?.system?.message === message ? sources.system.sections : []
      let offset = 0
      for (const { name, start, end } of sections) {
        if (start > offset) add({ kind: "overhead" }, message.content.slice(offset, start))
        add({ kind: "system", section: name, messageIndex }, message.content.slice(start, end))
        offset = end
      }
      if (sections.length === 0 || offset < message.content.length) {
        add({ kind: "system", messageIndex }, message.content.slice(offset))
      }
      continue
    }
    for (const [partIndex, part] of message.content.entries()) {
      if (partIndex > 0) add({ kind: "overhead" }, "\n")
      const position = { messageIndex, partIndex }
      const source: Source = part.type === "tool-call" || part.type === "tool-result"
        ? { ...position, kind: part.type, name: part.name, callId: part.id }
        : part.type === "text" && message.role !== "tool"
        ? { ...position, ...(sources?.parts.get(part) ?? { kind: message.role }) }
        : { ...position, kind: "other" }
      add(source, content(part))
    }
  }
  return { measured: prefix?.measured ?? 0, fragments }
}
