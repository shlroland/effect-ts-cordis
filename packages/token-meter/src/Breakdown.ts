import type { LlmRequest, PromptSources } from "@etsc/agent-runtime"
import { Prompt } from "effect/ai"
import type { TokenMeasurement } from "./TokenMeter.ts"

interface Position {
  readonly messageIndex: number
  readonly partIndex: number
}

type Source =
  | { readonly kind: "overhead" }
  | { readonly kind: "system"; readonly messageIndex: number; readonly section?: string }
  | { readonly kind: "tool-definition"; readonly name: string }
  | (Position & { readonly kind: "user" | "assistant" | "summary" | "other" })
  | (Position & { readonly kind: "context"; readonly source: string })
  | (Position & { readonly kind: "tool-call" | "tool-result"; readonly name: string; readonly callId: string })

export type UsageItem = Source & {
  readonly coverage: "prefix" | "added" | "estimated"
  readonly estimated: number
}

export interface TokenBreakdown {
  readonly measurement: TokenMeasurement
  readonly fullEstimate: number
  readonly items: ReadonlyArray<UsageItem>
  /** Whole-request estimate minus the sum of separately estimated items. */
  readonly difference: number
}

const separators = (length: number) => ",".repeat(Math.max(0, length - 1))

export function fragments(request: LlmRequest, prefixCount: number | undefined, sources?: PromptSources) {
  const prompt = Prompt.make(request.prompt)
  const tools = request.tools ?? []
  const base = prefixCount === undefined ? "estimated" : "prefix"
  const parts: Array<{ source: Source; coverage: UsageItem["coverage"]; text: string }> = []
  parts.push({
    source: { kind: "overhead" },
    coverage: base,
    text: JSON.stringify({ prompt: Prompt.empty, tools: [] }) + separators(tools.length)
  })
  for (const tool of tools) {
    parts.push({ source: { kind: "tool-definition", name: tool.name }, coverage: base, text: JSON.stringify(tool) })
  }
  for (const [messageIndex, message] of prompt.content.entries()) {
    const coverage = prefixCount !== undefined && messageIndex >= prefixCount ? "added" : base
    const comma = messageIndex === 0 ? "" : ","
    if (message.role === "system") {
      const sections = sources?.system?.message === message ? sources.system.sections : []
      let overhead = comma + JSON.stringify({ ...message, content: "" })
      let offset = 0
      for (const { name, start, end } of sections) {
        overhead += JSON.stringify(message.content.slice(offset, start)).slice(1, -1)
        parts.push({
          source: { kind: "system", section: name, messageIndex },
          coverage,
          text: JSON.stringify(message.content.slice(start, end)).slice(1, -1)
        })
        offset = end
      }
      if (sections.length === 0 || offset < message.content.length) {
        parts.push({
          source: { kind: "system", messageIndex },
          coverage,
          text: JSON.stringify(message.content.slice(offset)).slice(1, -1)
        })
      }
      parts.push({ source: { kind: "overhead" }, coverage, text: overhead })
      continue
    }
    parts.push({
      source: { kind: "overhead" },
      coverage,
      text: comma + JSON.stringify({ ...message, content: [] }) + separators(message.content.length)
    })
    for (const [partIndex, part] of message.content.entries()) {
      const position = { messageIndex, partIndex }
      const source: Source = part.type === "tool-call" || part.type === "tool-result"
        ? { ...position, kind: part.type, name: part.name, callId: part.id }
        : part.type === "text" && message.role !== "tool"
        ? { ...position, ...(sources?.parts.get(part) ?? { kind: message.role }) }
        : { ...position, kind: "other" }
      parts.push({ source, coverage, text: JSON.stringify(part) })
    }
  }
  return parts
}
