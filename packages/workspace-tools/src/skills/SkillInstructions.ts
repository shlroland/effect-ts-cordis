import {
  type ContextBudgets,
  type ContextChange,
  type ContextPlan,
  type ContextProviderState,
  type PrepareContext,
  renderContextText,
  SessionError
} from "@etsc/agent-runtime"
import { Effect, Option, Schema } from "effect"
import { Buffer } from "node:buffer"
import type { SkillMetadata } from "./SkillCatalog.ts"

const summaryPrefix = "Available skill: "
const skillSummary = (name: string, description?: string) => summaryPrefix + JSON.stringify({ name, description })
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
  readonly budget?: ContextBudgets.PrepareBudget | undefined
  readonly maxCatalogBytes?: number | undefined
  readonly previousText?: ReadonlyArray<string>
  readonly includeNotice?: boolean
  /** Replacements reuse their published description allocation or wait for a later step. */
  readonly fixedDescriptions?: ReadonlySet<string>
  /** Render the candidate as it will appear in the context message, including any update prefix. */
  readonly renderEntry?: (name: string, summary: string) => string
}

/** Render a budgeted catalog from the entries visible to the caller. */
export const budgetedSkillInstructions = Effect.fnUntraced(function*(
  skills: ReadonlyArray<SkillMetadata>,
  {
    budget,
    maxCatalogBytes,
    previousText = [],
    includeNotice = true,
    fixedDescriptions = new Set(),
    renderEntry = (_, summary) => summary
  }: CatalogRenderOptions = {}
) {
  const visible = skills.filter(({ autoinvoke, disableModelInvocation }) => autoinvoke && !disableModelInvocation)
    .toSorted((left, right) => left.name < right.name ? -1 : Number(left.name > right.name))
  const quota = budget === undefined ? Infinity : Math.floor(budget.capacity.available / 50)
  const maxBytes = maxCatalogBytes ?? (budget?.capacity.unit === "tokens" ? Infinity : 32 * 1024)
  if (visible.length === 0 || quota === 0) {
    return { entries: new Map<string, string>(), text: "", omitted: visible.length }
  }

  const estimate = Effect.fnUntraced(function*(text: string) {
    if (budget === undefined) return 0
    const estimate = yield* budget.estimateText(text)
    if (!isEstimate(estimate)) return yield* new SessionError({ message: "Invalid skill catalog estimate" })
    return estimate
  })
  let usedBytes = 0
  let usedQuota = 0
  for (const previous of previousText) {
    const context = (usedBytes === 0 ? "" : "\n") + renderContextText(previous)
    usedBytes += Buffer.byteLength(context)
    usedQuota += yield* estimate(context)
  }
  if (usedBytes >= maxBytes || usedQuota >= quota) {
    return { entries: new Map<string, string>(), text: "", omitted: visible.length }
  }
  const fits = Effect.fnUntraced(function*(text: string) {
    const context = (usedBytes === 0 ? "" : "\n") + renderContextText(text)
    if (usedBytes + Buffer.byteLength(context) > maxBytes) return false
    return usedQuota + (yield* estimate(context)) <= quota
  })
  const render = (entries: ReadonlyMap<string, string>) =>
    Array.from(entries, ([name, summary]) => renderEntry(name, summary)).join(separator)
  const full = new Map(visible.map(({ name, description }) => [name, skillSummary(name, description)]))
  const fullText = render(full)
  if (yield* fits(fullText)) return { entries: full, text: fullText, omitted: 0 }

  const minimum = new Map(visible.map(({ name }) => [
    name,
    fixedDescriptions.has(name) ? full.get(name)! : skillSummary(name)
  ]))
  let entries = new Map(minimum)
  let text = render(entries)
  if (!(yield* fits(text))) {
    entries = new Map()
    text = ""
    for (const { name } of visible) {
      const summary = minimum.get(name)!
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
      skillSummary(
        name,
        fixedDescriptions.has(name) || characters.length <= limit
          ? description
          : characters.slice(0, limit).join("") + "…"
      )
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
  if (includeNotice && omitted > 0) {
    const notice = `${omitted} additional ${omitted === 1 ? "skill was" : "skills were"} omitted from the catalog.`
    const candidate = text === "" ? notice : text + separator + notice
    if (yield* fits(candidate)) return { entries, text: candidate, omitted, notice }
  }
  return { entries, text, omitted }
})

export function renderSkillChange(change: ContextChange) {
  if (change.kind === "removed") return `Skill "${change.key}" is no longer listed. Disregard its earlier summary.`
  if (change.kind === "updated") return `Replace the earlier summary for "${change.key}".\n${change.text}`
  return change.text
}

const decodeSummary = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String)
})))

export const planSkillInstructions = Effect.fnUntraced(function*(
  skills: ReadonlyArray<SkillMetadata>,
  context: PrepareContext,
  previous: ContextProviderState,
  maxCatalogBytes?: number
): Effect.fn.Return<ContextPlan, SessionError> {
  const visible = skills.filter(({ autoinvoke, disableModelInvocation }) => autoinvoke && !disableModelInvocation)
  const eligible = new Set(visible.map(({ name }) => name))
  const previousText = previous.messages.map(({ text }) => text)
  const removals = Array.from(previous.entries.keys())
    .filter((key) => !eligible.has(key))
    .map((key) => renderSkillChange({ kind: "removed", key }))
  if (removals.length > 0) previousText.push(removals.join(separator))

  const candidates: Array<SkillMetadata> = []
  for (const skill of visible) {
    const entry = previous.entries.get(skill.name)
    let description = skill.description
    if (entry?.text?.startsWith(summaryPrefix)) {
      const published = decodeSummary(entry.text.slice(summaryPrefix.length))
      if (Option.isSome(published) && published.value.name === skill.name) {
        const old = published.value.description
        if (old === undefined) continue
        const limit = Array.from(old).length - (old.endsWith("…") ? 1 : 0)
        const characters = Array.from(description)
        if (characters.length > limit) description = characters.slice(0, limit).join("") + "…"
      }
    }
    if (entry !== undefined && entry.version === (yield* previous.versionOf(skillSummary(skill.name, description)))) {
      continue
    }
    candidates.push({ ...skill, description })
  }
  const catalog = yield* budgetedSkillInstructions(candidates, {
    budget: context.budget,
    maxCatalogBytes,
    previousText,
    includeNotice: previous.messages.length === 0,
    fixedDescriptions: new Set(previous.entries.keys()),
    renderEntry: (key, text) => renderSkillChange({ kind: previous.entries.has(key) ? "updated" : "added", key, text })
  })
  return {
    eligible,
    entries: catalog.entries,
    ...("notice" in catalog ? { notice: catalog.notice } : {})
  }
})
