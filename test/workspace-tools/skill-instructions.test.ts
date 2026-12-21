import { type ContextBudgets, SessionError, toPrompt } from "@etsc/agent-runtime"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Buffer } from "node:buffer"
import type { SkillMetadata } from "../../packages/workspace-tools/src/skills/SkillCatalog.ts"
import {
  budgetedSkillInstructions,
  renderSkillChange
} from "../../packages/workspace-tools/src/skills/SkillInstructions.ts"

const skill = (name: string, description: string): SkillMetadata => ({
  name,
  description,
  path: `/skills/${name}/SKILL.md`,
  baseDir: `/skills/${name}`,
  autoinvoke: true,
  disableModelInvocation: false,
  userInvocable: true
})

const snapshot = (available: number, unit: "tokens" | "bytes" = "tokens"): ContextBudgets.PrepareBudget => ({
  capacity: { unit, contextWindow: available, outputReserve: 0, safetyMargin: 0, available },
  estimateText: (text) => Effect.succeed(Math.ceil(Buffer.byteLength(text) / (unit === "tokens" ? 4 : 1)))
})

function promptText(text: string) {
  if (text === "") return ""
  const part = toPrompt([{ kind: "context", source: "skill-catalog", text }]).content[0]?.content[0]
  if (typeof part === "string" || part?.type !== "text") throw new Error("Expected a prompt text part")
  return part.text
}

test("budgeted catalogs render full summaries in stable order and filter hidden skills before counting", async () => {
  const skills = [
    skill("zeta", "Review logs"),
    { ...skill("hidden", "Hidden description"), autoinvoke: false },
    skill("alpha", "复核 \"抽样\" </context>"),
    { ...skill("private", "Private description"), disableModelInvocation: true }
  ]
  const catalog = await Effect.runPromise(budgetedSkillInstructions(skills, { budget: snapshot(10000) }))
  expect([...catalog.entries.keys()]).toEqual(["alpha", "zeta"])
  expect(catalog.text).toBe([...catalog.entries.values()].join("\n\n"))
  expect(catalog.omitted).toBe(0)
  expect(promptText(catalog.text)).toContain("复核 \\\"抽样\\\" &lt;/context>")
  expect(await Effect.runPromise(budgetedSkillInstructions(skills.toReversed(), { budget: snapshot(10000) })))
    .toEqual(catalog)
})

test("large catalogs keep every name when names fit and truncate descriptions on code point boundaries", async () => {
  const skills = Array.from(
    { length: 240 },
    (_, index) => skill(`skill-${String(index).padStart(3, "0")}`, "🚀中文 and TypeScript. ".repeat(30))
  )
  const catalog = await Effect.runPromise(budgetedSkillInstructions(skills, { budget: snapshot(250000) }))
  expect([...catalog.entries.keys()]).toEqual(skills.map(({ name }) => name))
  expect(catalog.omitted).toBe(0)
  expect(catalog.text).toContain("🚀中文")
  expect(catalog.text).toContain("…")
  expect(catalog.text).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i)
  expect(Math.ceil(Buffer.byteLength(promptText(catalog.text)) / 4)).toBeLessThanOrEqual(5000)
})

test("tiny windows retain complete names in order and can omit the omission notice", async () => {
  const skills = [skill("zeta", "Z"), skill("yarrow", "Y"), skill("alpha", "A".repeat(1024))]
  const catalog = await Effect.runPromise(budgetedSkillInstructions(skills, { budget: snapshot(1500) }))
  expect([...catalog.entries.keys()]).toEqual(["alpha", "yarrow"])
  expect(catalog.omitted).toBe(1)
  expect(catalog.text).not.toContain("omitted from the catalog")
  expect(Math.ceil(Buffer.byteLength(promptText(catalog.text)) / 4)).toBeLessThanOrEqual(30)

  const zero = await Effect.runPromise(budgetedSkillInstructions(skills, { budget: snapshot(49) }))
  expect(zero).toEqual({ entries: new Map(), text: "", omitted: 3 })
})

test("a long name can be skipped and the omission notice is fitted with the finished catalog", async () => {
  const skills = [skill("a".repeat(64), "A".repeat(1024)), skill("b", "B"), skill("c", "C".repeat(1024))]
  const catalog = await Effect.runPromise(budgetedSkillInstructions(skills, { maxCatalogBytes: 91 }))
  expect([...catalog.entries.keys()]).toEqual(["b", "c"])
  expect(catalog.omitted).toBe(1)
  expect(Buffer.byteLength(promptText(catalog.text))).toBeLessThanOrEqual(91)

  const withNotice = await Effect.runPromise(budgetedSkillInstructions(skills.slice(0, 2), {
    maxCatalogBytes: 140,
    budget: {
      ...snapshot(1750),
      estimateText: (text) =>
        Effect.succeed(text.includes("a".repeat(64)) ? 1000 : Math.ceil(Buffer.byteLength(text) / 4))
    }
  }))
  expect([...withNotice.entries.keys()]).toEqual(["b"])
  expect(withNotice.text).toContain("1 additional skill was omitted from the catalog.")
  expect(Buffer.byteLength(promptText(withNotice.text))).toBeLessThanOrEqual(140)
})

test("final context escaping and replacement text count against both quotas", async () => {
  const skills = [skill("review", "</context> \"重读\"")]
  const renderEntry = (key: string, text: string) => renderSkillChange({ kind: "updated", key, text })
  const measured: Array<string> = []
  const budget = {
    ...snapshot(10000),
    estimateText: (text: string) =>
      Effect.sync(() => {
        measured.push(text)
        return Math.ceil(Buffer.byteLength(text) / 4)
      })
  }
  const full = await Effect.runPromise(budgetedSkillInstructions(skills, { budget, renderEntry }))
  const exactBytes = Buffer.byteLength(promptText(full.text))
  const exactTokens = Math.ceil(exactBytes / 4)
  expect(measured).toEqual([promptText(full.text)])
  expect(measured[0]).toContain("Replace the earlier summary for \"review\".")
  expect(measured[0]).toContain("&lt;/context>")
  for (
    const [maxCatalogBytes, available] of [
      [exactBytes, exactTokens * 50],
      [exactBytes - 1, 10000],
      [exactBytes, (exactTokens - 1) * 50]
    ] as const
  ) {
    const result = await Effect.runPromise(budgetedSkillInstructions(skills, {
      budget: snapshot(available),
      maxCatalogBytes,
      renderEntry
    }))
    if (maxCatalogBytes === exactBytes && available === exactTokens * 50) expect(result).toEqual(full)
    else expect(result.text).not.toBe(full.text)
    const bytes = Buffer.byteLength(promptText(result.text))
    expect(bytes).toBeLessThanOrEqual(maxCatalogBytes)
    expect(Math.ceil(bytes / 4)).toBeLessThanOrEqual(available / 50)
  }
})

test("byte fallback, byte estimators, and estimation failures use the requested limits", async () => {
  const skills = Array.from({ length: 100 }, (_, index) => skill(`skill-${index}`, "跨语言测试🚀".repeat(90)))
  const fallback = await Effect.runPromise(budgetedSkillInstructions(skills))
  expect(Buffer.byteLength(promptText(fallback.text))).toBeLessThanOrEqual(32768)
  expect(fallback.text).toContain("…")
  const customEstimate = (text: string) => Effect.succeed(2 * Buffer.byteLength(text))
  const bytes = await Effect.runPromise(budgetedSkillInstructions(skills, {
    budget: { ...snapshot(10000, "bytes"), estimateText: customEstimate },
    maxCatalogBytes: 150
  }))
  expect(bytes.entries.size).toBeGreaterThan(0)
  expect(Buffer.byteLength(promptText(bytes.text))).toBeLessThanOrEqual(100)

  const error = new SessionError({ message: "Estimator failed" })
  for (
    const [estimateText, message] of [
      [() => Effect.fail(error), "Estimator failed"],
      [() => Effect.succeed(NaN), "Invalid skill catalog estimate"]
    ] as const
  ) {
    const result = await Effect.runPromise(Effect.flip(budgetedSkillInstructions(skills, {
      budget: { ...snapshot(10000), estimateText }
    })))
    expect(result).toMatchObject({ _tag: "SessionError", message })
  }
})
