import type { UsageItem } from "@etsc/token-meter"
import { Schema } from "effect"
import type { Prompt } from "effect/ai"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true })
const marker = "\n[... omitted from model input. Original result retained in session ...]\n"
const markerBytes = encoder.encode(marker).length

function shorten(text: string, limit: number) {
  const bytes = encoder.encode(text)
  if (bytes.length <= limit) return
  const half = Math.floor((limit - markerBytes) / 2)
  if (half < 4) return
  let end = half
  let start = bytes.length - half
  while ((bytes[end]! & 0xc0) === 0x80) end--
  while ((bytes[start]! & 0xc0) === 0x80) start++
  const preview = decoder.decode(bytes.subarray(0, end)) + marker + decoder.decode(bytes.subarray(start))
  if (encoder.encode(JSON.stringify(preview)).length >= encoder.encode(JSON.stringify(text)).length) return
  return preview
}

const isShellOutput = Schema.is(Schema.Struct({
  status: Schema.Literal("exited"),
  exitCode: Schema.Literal(0),
  output: Schema.String,
  truncated: Schema.Boolean
}))
const isJsonObject = Schema.is(Schema.JsonObject)

export function previewResult(name: string, result: unknown, limit: number): Schema.Json | undefined {
  if (typeof result === "string") return shorten(result, limit)
  if (name !== "shell" || !isShellOutput(result) || !isJsonObject(result)) return
  const output = shorten(result.output, limit)
  if (output !== undefined) return { ...result, output }
}

function paired(messages: ReadonlyArray<Prompt.Message>, index: number) {
  const message = messages[index]
  const previous = messages[index - 1]
  if (message?.role !== "tool" || previous?.role !== "assistant") return false
  const calls = previous.content.filter((part) => part.type === "tool-call")
  const names = new Map(calls.map((call) => [call.id, call.name]))
  if (names.size !== calls.length || calls.some((call) => call.providerExecuted)) return false
  for (const part of message.content) {
    if (part.type !== "tool-result" || part.providerExecuted || names.get(part.id) !== part.name) return false
    names.delete(part.id)
  }
  return calls.length > 0 && names.size === 0
}

/** Keep the newest complete group intact. Positions refer to this prompt only. */
export function candidates(prompt: Prompt.Prompt, items: ReadonlyArray<UsageItem>) {
  const messages = prompt.content
  const groups = messages.flatMap((_, index) => paired(messages, index) ? [index] : [])
  const eligible = new Set(groups.slice(0, -1))
  return items.flatMap((item) => {
    if (item.kind !== "tool-result" || !eligible.has(item.messageIndex)) return []
    const message = messages[item.messageIndex]
    if (message?.role !== "tool") return []
    const part = message.content[item.partIndex]
    if (
      part?.type !== "tool-result" || part.name !== item.name || part.id !== item.callId ||
      part.isFailure || part.modelOutput !== undefined
    ) return []
    return [{ part, messageIndex: item.messageIndex, estimated: item.estimated }]
  }).sort((a, b) => a.messageIndex - b.messageIndex || b.estimated - a.estimated)
}
