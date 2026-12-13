import type { ContextChange } from "@etsc/agent-runtime"
import { Buffer } from "node:buffer"
import type { SkillMetadata } from "./SkillCatalog.ts"

export function skillInstructions(skills: ReadonlyArray<SkillMetadata>, maxBytes = Infinity) {
  const entries = new Map<string, string>()
  let remaining = maxBytes
  let omitted = 0
  for (const { autoinvoke, name, description } of skills) {
    if (!autoinvoke) continue
    const summary = `Available skill: ${JSON.stringify({ name, description })}`
    const size = Buffer.byteLength(summary) + (entries.size ? 2 : 0)
    if (size > remaining) {
      omitted++
      continue
    }
    remaining -= size
    entries.set(name, summary)
  }
  return { entries, omitted }
}

export function renderSkillChange(change: ContextChange) {
  if (change.kind === "removed") return `Skill "${change.key}" is no longer listed. Disregard its earlier summary.`
  if (change.kind === "updated") return `Replace the earlier summary for "${change.key}".\n${change.text}`
  return change.text
}
