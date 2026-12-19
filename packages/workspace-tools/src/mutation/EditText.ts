import { ToolError } from "@etsc/agent-runtime"
import { Array as Arr, Effect, Schema } from "effect"

export const EditChange = Schema.Struct({
  oldText: Schema.NonEmptyString,
  newText: Schema.String
})

interface Line {
  readonly originalStart: number
  readonly matchStart: number
  readonly ending: string
}

interface Replacement {
  readonly start: number
  readonly end: number
  readonly text: string
}

const normalizeEndings = (text: string) => text.replace(/\r\n?/g, "\n")

const normalizeForMatch = (line: string) =>
  line.normalize("NFKC").trimEnd()
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, "\"")
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ")

const normalizeFuzzyText = (text: string) => text.split("\n").map(normalizeForMatch).join("\n")

function makeView(source: string, fuzzy: boolean) {
  const lines: Array<Line> = []
  const parts: Array<string> = []
  let matchStart = 0
  for (const match of source.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)) {
    const [, body = "", ending = ""] = match
    const part = (fuzzy ? normalizeForMatch(body) : body) + (ending ? "\n" : "")
    lines.push({ originalStart: match.index, matchStart, ending })
    parts.push(part)
    matchStart += part.length
  }
  return { text: parts.join(""), lines }
}

function splice(text: string, replacements: ReadonlyArray<Replacement>, start = 0, end = text.length) {
  const parts: Array<string> = []
  let position = start
  for (const replacement of replacements) {
    parts.push(text.slice(position, replacement.start), replacement.text)
    position = replacement.end
  }
  parts.push(text.slice(position, end))
  return parts.join("")
}

function toOriginal(
  source: string,
  view: ReturnType<typeof makeView>,
  replacements: ReadonlyArray<Replacement>,
  fuzzy: boolean
) {
  const { lines, text } = view
  const lineAt = (position: number) => {
    let index = 0
    for (let upper = lines.length; upper - index > 1;) {
      const middle = Math.floor((upper + index) / 2)
      if (Arr.getUnsafe(lines, middle).matchStart <= position) index = middle
      else upper = middle
    }
    return index
  }
  const offsetAt = (position: number) => {
    const line = Arr.getUnsafe(lines, lineAt(position))
    return line.originalStart + position - line.matchStart
  }
  const withEndings = (text: string, line: number) =>
    text.replaceAll("\n", Arr.getUnsafe(lines, line).ending || lines[line - 1]?.ending || "\n")

  if (!fuzzy) {
    return splice(
      source,
      replacements.map(({ start, end, text }) => ({
        start: offsetAt(start),
        end: offsetAt(end),
        text: withEndings(text, lineAt(start))
      }))
    )
  }

  const groups: Array<{ first: number; last: number; replacements: Array<Replacement> }> = []
  for (const replacement of replacements) {
    const first = lineAt(replacement.start)
    const last = lineAt(replacement.end - 1)
    const previous = groups.at(-1)
    if (previous && first <= previous.last) {
      previous.last = last
      previous.replacements.push(replacement)
    } else {
      groups.push({ first, last, replacements: [replacement] })
    }
  }
  return splice(
    source,
    groups.map(({ first, last, replacements }) => {
      const start = Arr.getUnsafe(lines, first)
      const next = lines[last + 1]
      return {
        start: start.originalStart,
        end: next?.originalStart ?? source.length,
        text: withEndings(splice(text, replacements, start.matchStart, next?.matchStart), first)
      }
    })
  )
}

export const applyEdits = Effect.fnUntraced(function*(
  original: string,
  edits: ReadonlyArray<typeof EditChange.Type>,
  path: string
) {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : ""
  const source = original.slice(bom.length)
  const exact = makeView(source, false)
  const changes = edits.map(({ oldText, newText }) => ({
    oldText: normalizeEndings(oldText),
    newText: normalizeEndings(newText)
  }))
  const fuzzy = changes.some(({ oldText }) => !exact.text.includes(oldText))
  const view = fuzzy ? makeView(source, true) : exact
  const fuzzyText = fuzzy ? view.text : normalizeFuzzyText(exact.text)
  const fail = (message: string) => new ToolError({ message: `Cannot edit ${path}: ${message}` })
  const replacements: Array<Replacement> = []
  for (const [index, { oldText, newText }] of changes.entries()) {
    const normalized = normalizeFuzzyText(oldText)
    const search = fuzzy ? normalized : oldText
    const start = search === "" ? -1 : view.text.indexOf(search)
    if (start === -1) return yield* fail(`edits[${index}].oldText was not found`)

    const comparable = normalized === "" ? oldText : normalized
    const content = normalized === "" ? exact.text : fuzzyText
    const first = content.indexOf(comparable)
    if (first !== -1 && content.indexOf(comparable, first + 1) !== -1) {
      return yield* fail(`edits[${index}].oldText matched more than once. Include more surrounding text.`)
    }
    replacements.push({ start, end: start + search.length, text: newText })
  }

  replacements.sort((left, right) => left.start - right.start)
  let previousEnd = 0
  for (const replacement of replacements) {
    if (previousEnd > replacement.start) return yield* fail("edits overlap. Combine them or target disjoint regions.")
    previousEnd = replacement.end
  }
  const updated = toOriginal(source, view, replacements, fuzzy)
  if (updated === source) return yield* fail("no changes to apply")
  return bom + updated
})
