import { matchesGlob } from "node:path"
import { isSeq, parseDocument } from "yaml"

export type RuleFormat = "cursor" | "claude"

function patterns(value: unknown): ReadonlyArray<string> {
  if (value === undefined || value === null) return []
  // Cursor also accepts comma-separated globs. Keep brace alternatives together.
  const list: Array<unknown> = typeof value === "string"
    ? value.split(/,(?![^{}]*\})/u)
    : Array.isArray(value)
    ? value
    : [value]
  return list.map((item) => {
    if (typeof item !== "string" || item.trim() === "") throw new Error("Expected a non-empty glob")
    return item.trim()
  })
}

export function applicableRule(text: string, format: RuleFormat, targets: ReadonlySet<string>) {
  const header = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/mu.exec(text)
  if (header?.index !== 0) return format === "claude" ? text : undefined

  const document = parseDocument(header[1] ?? "")
  const error = document.errors[0]
  if (error !== undefined) throw error
  const body = text.slice(header[0].length).trim()
  if (!body) return
  if (format === "cursor" && document.get("alwaysApply") === true) return body
  const field = format === "cursor" ? "globs" : "paths"
  if (!document.has(field)) return format === "claude" ? body : undefined
  const value = document.get(field)
  const globs = patterns(isSeq(value) ? value.toJSON() : value)
  for (const target of targets) {
    if (globs.some((glob) => matchesGlob(target, glob))) {
      return "Applies to workspace paths matching " + JSON.stringify(globs) + ".\n\n" + body
    }
  }
  return undefined
}
