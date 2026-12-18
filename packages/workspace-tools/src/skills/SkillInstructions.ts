import { type ContextBudgets, type ContextChange, renderContextText, SessionError } from "@etsc/agent-runtime"
import { Effect, Schema } from "effect"
import { Buffer } from "node:buffer"
import type { SkillMetadata } from "./SkillCatalog.ts"

const skillSummary = (name: string, description?: string) => `Available skill: ${JSON.stringify({ name, description })}`
const separator = "\n\n"

export function skillInstructions(skills: ReadonlyArray<SkillMetadata>, maxBytes = Infinity) {
  const entries = new Map<string, string>()
  let remaining = maxBytes
  let omitted = 0
  for (const { autoinvoke, name, description } of skills) {
    if (!autoinvoke) continue
    const summary = skillSummary(name, description)
    const size = Buffer.byteLength(summary) + (entries.size ? separator.length : 0)
    if (size > remaining) {
      omitted++
      continue
    }
    remaining -= size
    entries.set(name, summary)
  }
  return { entries, omitted }
}

const isEstimate = Schema.is(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))

interface CatalogRenderOptions {
  readonly budget?: ContextBudgets.PrepareBudget
  readonly maxCatalogBytes?: number
  /** Render the candidate as it will appear in the context message, including any update prefix. */
  readonly renderEntry?: (name: string, summary: string) => string
}

/** Render a budgeted catalog from the entries visible to the caller. */
export const budgetedSkillInstructions = Effect.fnUntraced(function*(
  skills: ReadonlyArray<SkillMetadata>,
  { budget, maxCatalogBytes, renderEntry = (_, summary) => summary }: CatalogRenderOptions = {}
) {
  const visible = skills.filter(({ autoinvoke, disableModelInvocation }) => autoinvoke && !disableModelInvocation)
    .toSorted((left, right) => left.name < right.name ? -1 : Number(left.name > right.name))
  const quota = budget === undefined ? Infinity : Math.floor(budget.capacity.available / 50)
  const maxBytes = maxCatalogBytes ?? (budget?.capacity.unit === "tokens" ? Infinity : 32 * 1024)
  if (visible.length === 0 || quota === 0) {
    return { entries: new Map<string, string>(), text: "", omitted: visible.length }
  }

  const fits = Effect.fnUntraced(function*(text: string) {
    const context = renderContextText(text)
    if (Buffer.byteLength(context) > maxBytes) return false
    if (budget === undefined) return true
    const estimate = yield* budget.estimateText(context)
    if (!isEstimate(estimate)) return yield* new SessionError({ message: "Invalid skill catalog estimate" })
    return estimate <= quota
  })
  const render = (entries: ReadonlyMap<string, string>) =>
    Array.from(entries, ([name, summary]) => renderEntry(name, summary)).join(separator)
  const full = new Map(visible.map(({ name, description }) => [name, skillSummary(name, description)]))
  const fullText = render(full)
  if (yield* fits(fullText)) return { entries: full, text: fullText, omitted: 0 }

  let entries = new Map(visible.map(({ name }) => [name, skillSummary(name)]))
  let text = render(entries)
  if (!(yield* fits(text))) {
    entries = new Map()
    text = ""
    for (const { name } of visible) {
      const summary = skillSummary(name)
      const row = renderEntry(name, summary)
      const candidate = text === "" ? row : text + separator + row
      if (!(yield* fits(candidate))) continue
      entries.set(name, summary)
      text = candidate
    }
  }

  const selected = visible.filter(({ name }) => entries.has(name))
    .map(({ name, description }) => ({ name, description, characters: Array.from(description) }))
  let lower = 1
  let upper = selected.reduce((maximum, { characters }) => Math.max(maximum, characters.length), 0)
  if (selected.length > 0 && selected.length < visible.length) {
    const candidate = new Map(selected.map(({ name }) => [name, full.get(name)!]))
    const candidateText = render(candidate)
    if (yield* fits(candidateText)) {
      entries = candidate
      text = candidateText
      upper = 0
    }
  }
  while (lower <= upper) {
    const limit = Math.floor((lower + upper) / 2)
    const candidate = new Map(selected.map(({ name, description, characters }) => [
      name,
      skillSummary(name, characters.length <= limit ? description : characters.slice(0, limit).join("") + "…")
    ]))
    const candidateText = render(candidate)
    if (yield* fits(candidateText)) {
      entries = candidate
      text = candidateText
      lower = limit + 1
    } else {
      upper = limit - 1
    }
  }

  const omitted = visible.length - entries.size
  if (omitted > 0) {
    const notice = `${omitted} additional ${omitted === 1 ? "skill was" : "skills were"} omitted from the catalog.`
    const candidate = text === "" ? notice : text + separator + notice
    if (yield* fits(candidate)) text = candidate
  }
  return { entries, text, omitted }
})

export function renderSkillChange(change: ContextChange) {
  if (change.kind === "removed") return `Skill "${change.key}" is no longer listed. Disregard its earlier summary.`
  if (change.kind === "updated") return `Replace the earlier summary for "${change.key}".\n${change.text}`
  return change.text
}
