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

export type CompactionBoundary =
  | { readonly version: 1; readonly coversThrough: number }
  | Omit<Extract<CompactionCommit, { version: 2 }>, "summary" | "operationId">

/** Preserve recent turns and replay the active task and its instructions verbatim. */
export function covers(boundary: CompactionBoundary, seq: number, event: SessionEvent) {
  if (seq > boundary.coversThrough) return false
  if (boundary.version === 1) return true
  if (seq < boundary.turnStartSeq) return boundary.priorThrough !== null && seq <= boundary.priorThrough
  return event.kind !== "user" && event.kind !== "context" && event.kind !== "context-batch"
}

/** Scan in log order so a later result cannot retroactively validate a commit. */
export function scanBoundaries(records: Iterable<RecordInput>) {
  const visible = new Map<number, SessionEvent>()
  const turns: Array<number> = []
  const steps: Array<StepBoundary> = []
  const pending = new Map<string, string>()
  const queued = new Set<string>()
  const started = new Set<string>()
  let active: { turnId: TurnId; turnStartSeq: number } | undefined
  let legacy = false
  let valid = true
  let latest: CompactionCommit | undefined

  const canCompact = () => valid && !queued.size && !pending.size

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
      if (entry.version === 1) {
        if (!turns.includes(entry.coversThrough)) throw new Error("Compaction must end at a settled turn")
      } else {
        const cut = steps[entry.step - 1]
        if (
          !canCompact() || !cut || entry.step >= steps.length ||
          cut.turnId !== entry.turnId || cut.turnStartSeq !== entry.turnStartSeq ||
          cut.coversThrough !== entry.coversThrough ||
          (entry.priorThrough !== null &&
            (!turns.includes(entry.priorThrough) || entry.priorThrough >= entry.turnStartSeq))
        ) {
          throw new Error("Invalid intra-turn compaction boundary")
        }
      }
      for (const [index, event] of visible) {
        if (covers(entry, index, event)) visible.delete(index)
      }
      latest = entry
      continue
    }
    const { event } = record
    visible.set(seq, event)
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
  return { turns, steps: canCompact() ? steps.slice(0, -1) : [], latest, visible }
}
