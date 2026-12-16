import type { CompactionCommit } from "./ContextCompaction.ts"
import type { SessionEvent, TurnId } from "./Session.ts"

type RecordInput =
  | { readonly seq: number; readonly event: SessionEvent }
  | { readonly seq: number; readonly commit: CompactionCommit }

export interface StepBoundary {
  readonly turnId: TurnId
  readonly turnStartSeq: number
  readonly step: number
  readonly coversThrough: number
}

/** Scan in log order so a later result cannot retroactively validate a commit. */
export function scanBoundaries(records: Iterable<RecordInput>) {
  const turns: Array<number> = []
  const steps: Array<StepBoundary> = []
  const pending = new Map<string, string>()
  const queued = new Set<string>()
  const started = new Set<string>()
  let active: { turnId: TurnId; turnStartSeq: number } | undefined
  let legacy = false
  let valid = true
  let latest: CompactionCommit | undefined

  function complete(seq: number) {
    if (!active || !valid) return
    steps.push({ ...active, step: steps.length + 1, coversThrough: seq })
    queued.clear()
    started.clear()
    legacy = false
  }

  for (const record of records) {
    const { seq } = record
    if ("commit" in record) {
      const entry = record.commit
      if (entry.coversThrough >= seq || entry.coversThrough <= (latest?.coversThrough ?? -1)) {
        throw new Error("Invalid compaction coverage")
      }
      if (!turns.includes(entry.coversThrough)) throw new Error("Compaction must end at a settled turn")
      latest = entry
      continue
    }
    const { event } = record
    switch (event.kind) {
      case "turn-started":
        if (active) throw new Error("Overlapping Session turns")
        active = { turnId: event.turnId, turnStartSeq: seq }
        pending.clear()
        queued.clear()
        started.clear()
        steps.length = 0
        legacy = false
        valid = true
        break
      case "turn-ended":
        if (active?.turnId === event.turnId && pending.size === 0) turns.push(seq)
        active = undefined
        steps.length = 0
        break
      case "tool-queued":
        if (legacy || queued.has(event.id)) valid = false
        queued.add(event.id)
        pending.set(event.id, event.name)
        break
      case "tool-started":
        if (legacy || !pending.has(event.id) || started.has(event.id)) valid = false
        started.add(event.id)
        break
      case "assistant":
        if (event.interrupted || legacy || pending.size > 0) valid = false
        if (event.calls?.length) {
          if (queued.size) valid = false
          legacy = true
          for (const call of event.calls) {
            if (pending.has(call.id)) valid = false
            pending.set(call.id, call.name)
          }
        } else complete(seq)
        break
      case "tool-result":
        if (event.id === undefined) {
          valid = false
          break
        }
        if (pending.get(event.id) !== event.name) valid = false
        if (!legacy && event.result.kind === "success" && !started.has(event.id)) valid = false
        pending.delete(event.id)
        if (legacy && pending.size === 0) complete(seq)
        break
      case "tool-call":
      case "assistant-incomplete":
      case "turn-failed":
        valid = false
        break
      default:
        if (queued.size || legacy) valid = false
    }
  }
  return { turns, steps: valid && !queued.size && !pending.size ? steps.slice(0, -1) : [], latest }
}
