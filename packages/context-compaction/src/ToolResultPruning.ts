import { type HistorySegmentId, type ModelStep, scanCompactionHistory, type Session } from "@etsc/agent-runtime"
import type { TokenMeter, UsageItem } from "@etsc/token-meter"
import { Effect, Schema } from "effect"
import { Prompt } from "effect/ai"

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

export const minPreviewBytes = markerBytes + 8

export function makePruner(meter: typeof TokenMeter.Service, limit: number, intraTurn: boolean) {
  const cache = new WeakMap<Session, { segmentId: HistorySegmentId; previews: ReadonlyMap<number, Schema.Json> }>()
  const restore = Effect.fnUntraced(function*(step: ModelStep) {
    const saved = cache.get(step.session)
    if (!saved) return
    const segment = step.session.timeline?.segmentId
    const records = step.sources?.resultSeqs
    if (!segment || !records || !step.setToolResultPreviews || saved.segmentId !== (yield* segment)) {
      cache.delete(step.session)
      return
    }
    const visible = new Set(records.values())
    const previews = new Map([...saved.previews].filter(([seq]) => visible.has(seq)))
    if (previews.size === 0) {
      cache.delete(step.session)
      return
    }
    yield* step.setToolResultPreviews(previews)
    cache.set(step.session, { segmentId: saved.segmentId, previews })
  })

  const prune = Effect.fnUntraced(function*(step: ModelStep, threshold: number) {
    const segment = step.session.timeline?.segmentId
    const records = step.sources?.resultSeqs
    const apply = step.setToolResultPreviews
    if (!segment || !records?.size || !apply) return false
    const segmentId = yield* segment
    // Keep unfinished work available to the model until a summary covers the original records.
    let through = Infinity
    if (intraTurn) {
      const { turns, visible } = yield* scanCompactionHistory(yield* step.session.currentRecords)
      const completed = turns.findLast((seq) => {
        const event = visible.get(seq)
        return event?.kind === "turn-ended" && event.status === "completed"
      })
      if (completed === undefined) return false
      through = completed
    }
    const report = yield* meter.breakdown(step.request, step.previousUsage, step.sources)
    const ordered = candidates(Prompt.make(step.request.prompt), report.items)
    const original = cache.get(step.session)?.previews
    const previews = new Map(original)
    let full = report.fullEstimate
    let total = report.measurement.total
    for (const { part } of ordered) {
      const seq = records.get(part)
      if (seq === undefined || seq > through || previews.has(seq)) continue
      const preview = previewResult(part.name, part.result, limit)
      if (preview === undefined) continue
      previews.set(seq, preview)
      const request = yield* apply(previews)
      const size = (yield* meter.measure(request)).total
      if (size >= full) {
        previews.delete(seq)
        yield* apply(previews)
        continue
      }
      full = size
      total = step.previousUsage ? (yield* meter.measure(request, step.previousUsage)).total : size
      if (total <= threshold) break
    }
    if (previews.size === (original?.size ?? 0)) return false
    if (total >= report.measurement.total) {
      yield* apply(original ?? new Map())
      return false
    }
    cache.set(step.session, { segmentId, previews })
    return total <= threshold
  })
  return { restore, prune, current: (session: Session) => cache.get(session)?.previews }
}
