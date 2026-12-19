import type { Files, WorkspaceAccess } from "@etsc/environment"
import { Effect, Schema } from "effect"
import matter from "gray-matter"
import { Buffer } from "node:buffer"
import { parse } from "yaml"
import { makeStrictUtf8Decoder } from "../text/Utf8.ts"

const decodeMetadata = Schema.decodeUnknownSync(Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), Schema.isMaxLength(64)),
  description: Schema.String.check(Schema.isMaxLength(1024)),
  "disable-model-invocation": Schema.optional(Schema.Boolean),
  "user-invocable": Schema.optional(Schema.Boolean),
  metadata: Schema.optional(Schema.Struct({ "opencode/autoinvoke": Schema.optional(Schema.Boolean) }))
}))

export class SkillError extends Schema.TaggedError<SkillError>()("SkillError", {
  message: Schema.String
}) {}

function parseSkill(bytes: Buffer, mode: "discover" | "load") {
  // Discovery tolerates malformed body bytes. Only a strictly decoded document can reach the model.
  const text = (mode === "load" ? makeStrictUtf8Decoder().decode(bytes) : bytes.toString("utf8")).replace(
    /^\uFEFF/u,
    ""
  )
  // Only accept a plain YAML opening line. Never let a file select an executable matter engine.
  if (!/^---[ \t]*\r?\n/.test(text)) throw new Error("Expected YAML frontmatter at the start of SKILL.md")
  // Passing options also disables gray-matter's process-wide cache of complete documents.
  const document = matter(text, { engines: { yaml: (source: string) => parse(source, { maxAliasCount: 0 }) } })
  if (!/^\n---[ \t]*(?:\r?\n|$)/.test(text.slice(3 + document.matter.length))) {
    throw new Error("Expected a closing YAML frontmatter delimiter")
  }
  if (mode === "discover" && document.matter.includes("\uFFFD")) makeStrictUtf8Decoder().decode(bytes)
  const fields = decodeMetadata(document.data)
  const description = fields.description.trim().replace(/\s+/gu, " ")
  if (!description) throw new Error("Expected a non-empty description")
  const metadata = {
    name: fields.name,
    description,
    disableModelInvocation: fields["disable-model-invocation"] ?? false,
    userInvocable: fields["user-invocable"] ?? true,
    autoinvoke: fields.metadata?.["opencode/autoinvoke"] ?? true
  }
  const content = document.content.trim()
  if (mode === "load" && (!content || content.includes("\0"))) throw new Error("Expected a non-empty UTF-8 skill body")
  return { metadata, content }
}

export function makeSkillReader(
  maxFileBytes: number,
  fs: Pick<Files, "stat"> & Pick<WorkspaceAccess, "realPath"> & { openNoFollow: Files["open"] }
) {
  const read = Effect.fnUntraced(function*(path: string, mode: "discover" | "load") {
    const fail = (message: string) => new SkillError({ message: `${path}: ${message}` })
    if ((yield* fs.realPath(path)) !== path || (yield* fs.stat(path)).type !== "File") {
      return yield* fail("Expected a regular file at the discovered path")
    }
    const file = yield* fs.openNoFollow(path)
    const info = yield* file.stat
    if (info.type !== "File") return yield* fail("Expected a regular file")
    const size = Number(info.size)
    if (size > maxFileBytes) return yield* fail(`Skill exceeds ${maxFileBytes} bytes`)
    const bytes = Buffer.alloc(size + 1)
    let used = 0
    while (used < bytes.length) {
      const count = yield* file.read(bytes.subarray(used))
      if (count === 0) break
      used += count
    }
    if (used !== size) return yield* fail("Skill changed while reading, retry")
    return yield* Effect.try({
      try: () => parseSkill(bytes.subarray(0, used), mode),
      catch: (cause) => fail(cause instanceof Error ? cause.message : String(cause))
    })
  }, Effect.scoped)
  return {
    discover: (path: string) => read(path, "discover").pipe(Effect.map(({ metadata }) => metadata)),
    load: (path: string) => read(path, "load")
  }
}
