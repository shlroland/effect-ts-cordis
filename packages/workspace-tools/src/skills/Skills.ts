import { ContextMessages, makeTool, SessionError, ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { Buffer } from "node:buffer"
import { environmentUnavailable } from "../workspace/Permission.ts"
import { Workspace } from "../workspace/Workspace.ts"
import { makeSkillCatalog, type SkillMetadata, SkillsOptions } from "./SkillCatalog.ts"

import { planSkillInstructions, renderSkillChange, skillInstructions } from "./SkillInstructions.ts"

export type { SkillMetadata, SkillsOptions } from "./SkillCatalog.ts"

export const Skills = Plugin.service("@etsc/workspace-tools/Skills")<{
  readonly catalog: ReadonlyArray<SkillMetadata>
  readonly diagnostics: ReadonlyArray<string>
}>()

const SkillInput = Schema.Struct({ name: Schema.NonEmptyString })
const guidance =
  "Resolve references against baseDir. Read files or run scripts separately. Instructions do not grant permissions."

function preview(content: string) {
  const lines = content.split("\n", 2001)
  if (lines.length <= 2000 && Buffer.byteLength(content) <= 50 * 1024) return { content }
  const bytes = Buffer.from(lines.slice(0, 2000).join("\n"))
  let end = Math.min(bytes.length, 50 * 1024)
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
  return {
    content: bytes.subarray(0, end).toString("utf8"),
    truncated: true,
    notice: "Partial instructions. Read the complete SKILL.md at path before following this skill."
  }
}

export const skillsPlugin = (options: SkillsOptions = {}) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.effect(Skills, function*() {
    const options = yield* Schema.decodeUnknownEffect(SkillsOptions)(entry.config === undefined ? {} : entry.config)
    const tools = yield* Tools
    const contexts = yield* ContextMessages
    const { catalog, diagnostics, permitted, load, binding } = yield* makeSkillCatalog(options)
    const { bindingId } = binding
    const unavailable = environmentUnavailable(binding)
    for (const diagnostic of diagnostics) yield* Effect.logWarning(diagnostic)
    // Policy plugins can be mounted or replaced after discovery. Budget only visible entries.
    let previous: ReadonlyArray<SkillMetadata> = []
    let summaries = skillInstructions([])
    const visibleSkills = () => permitted.filter(({ name }) => tools.visible("skill", name))
    const current = () => {
      const visible = visibleSkills()
      if (visible.length !== previous.length || visible.some((skill, i) => skill !== previous[i])) {
        previous = visible
        summaries = skillInstructions(visible, options.maxCatalogBytes)
      }
      return summaries
    }
    yield* contexts.register(
      options.dynamicCatalogBudget === true
        ? {
          name: "skill-catalog",
          order: 15,
          plan: (context, previous) =>
            planSkillInstructions(visibleSkills(), context, previous, options.maxCatalogBytes),
          render: renderSkillChange
        }
        : {
          name: "skill-catalog",
          order: 15,
          prepare: () => Effect.sync(() => current().entries),
          render: renderSkillChange
        }
    )
    if (permitted.length > 0) {
      yield* tools.register(makeTool({
        name: "skill",
        permission: {
          action: "skill",
          unavailable,
          resolve: ({ name }) => Effect.succeed({ resource: name, bindingId })
        },
        description: [
          "Load SKILL.md instructions by exact name when a skill matches the task.",
          "Use a listed skill or one explicitly named by the user. Already expanded skills need no second call.",
          guidance
        ].join("\n"),
        inputSchema: Schema.toStandardSchemaV1(SkillInput),
        parallelSafe: true,
        run: ({ name }) =>
          load(name, "model").pipe(
            Effect.map(({ content, ...skill }) => ({ ...skill, ...preview(content) })),
            Effect.mapError((e) => new ToolError({ message: e.message }))
          )
      }))
    }
    yield* contexts.register({
      name: "skills",
      order: 20,
      onInput: Effect.fnUntraced(function*({ text, sessionId }) {
        const command = /^\/skill(?:[: \t])\s*(\S+)(?:\s|$)/u.exec(text)
        if (!command) return
        const name = command[1]!
        const invoke = tools.authorize({
          tool: "skill",
          sessionId,
          targets: [{ action: "skill", resource: name, bindingId }]
        })
          .pipe(Effect.andThen(() => load(name, "user")))
        const skill = yield* Effect.raceFirst(unavailable, invoke).pipe(
          Effect.mapError((e) => new SessionError({ message: e.message }))
        )
        return [
          `User invoked skill "${skill.name}" (baseDir: ${JSON.stringify(skill.baseDir)}).`,
          guidance,
          `Supporting files${skill.filesTruncated ? " (sample)" : ""}: ${JSON.stringify(skill.files)}`,
          "",
          skill.content
        ].join("\n")
      })
    })
    return Skills.of({
      catalog,
      get diagnostics() {
        if (options.dynamicCatalogBudget === true) return diagnostics
        const { omitted } = current()
        return omitted
          ? [...diagnostics, `Omitted ${omitted} skill summaries from context: maxCatalogBytes exceeded`]
          : diagnostics
      }
    })
  }).pipe(Plugin.requires([Workspace, Tools, ContextMessages]))
