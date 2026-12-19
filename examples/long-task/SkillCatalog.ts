import { Effect, FileSystem } from "effect"
import type { Prompt } from "effect/ai"
import { join } from "node:path"

export const generatedSkills = Array.from({ length: 240 }, (_, index) => ({
  name: `skill-${String(index).padStart(3, "0")}`,
  description: [
    "Review source files.",
    "核对中文说明、配置和 TypeScript 测试。".repeat(3),
    "Inspect build logs and document the result. 中文校验🚀 ".repeat(6).trim()
  ][index % 3]!
}))

export const catalogTexts = (prompt: Prompt.Prompt) =>
  prompt.content.flatMap((message) =>
    message.role === "user"
      ? message.content.flatMap((part) =>
        part.type === "text" && part.text.startsWith("<context>\nAvailable skill: ") ? [part.text] : []
      )
      : []
  )

export const writeCatalogSkill = Effect.fnUntraced(function*(
  cwd: string,
  name: string,
  description: string,
  fields = ""
) {
  const fs = yield* FileSystem.FileSystem
  const dir = join(cwd, ".agents", "skills", name)
  yield* fs.makeDirectory(dir, { recursive: true })
  yield* fs.writeFileString(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${fields}---\nBody ${name}`
  )
  return dir
})
