import { EnvironmentError } from "@etsc/environment"
import { Effect, Result, Schema } from "effect"
import { discoveryFiles, isWithinWorkspace, localBinding, Workspace } from "../workspace/Workspace.ts"
import { makeSkillReader, SkillError } from "./SkillFile.ts"
import { makeSkillResources } from "./SkillResources.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
export const SkillsOptions = Schema.Struct({
  directories: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  warnOnConflict: Schema.optional(Schema.Boolean),
  maxFileBytes: Schema.optional(PositiveInt),
  maxCatalogBytes: Schema.optional(PositiveInt),
  dynamicCatalogBudget: Schema.optional(Schema.Boolean)
})
export type SkillsOptions = typeof SkillsOptions.Type

export interface SkillMetadata {
  readonly name: string
  readonly description: string
  readonly path: string
  readonly baseDir: string
  readonly disableModelInvocation: boolean
  readonly userInvocable: boolean
  readonly autoinvoke: boolean
}

export const makeSkillCatalog = Effect.fnUntraced(function*(options: SkillsOptions) {
  const workspace = yield* Workspace
  const { root, cwd } = workspace
  const binding = workspace.binding ?? (yield* localBinding)
  const fs = yield* discoveryFiles(binding)
  const paths = binding.path
  const { openNoFollow } = fs
  if (!openNoFollow) {
    return yield* new EnvironmentError({
      reason: "Unsupported",
      message: "Environment cannot open files without following symbolic links"
    })
  }
  const resources = makeSkillResources(paths, fs)
  const reader = makeSkillReader(options.maxFileBytes ?? 64 * 1024, { ...fs, openNoFollow })
  const diagnostics: Array<string> = []
  const visited = new Set<string>()
  const byName = new Map<string, SkillMetadata>()

  const scan = Effect.fnUntraced(function*(
    directory: string,
    boundary: string | undefined,
    kind: "default" | "configured" | "nested"
  ): Effect.fn.Return<void, EnvironmentError> {
    const resolved = yield* Effect.result(fs.realPath(directory))
    if (Result.isFailure(resolved)) {
      if (resolved.failure._tag === "EnvironmentError") return yield* resolved.failure
      if (kind !== "default" || resolved.failure.reason._tag !== "NotFound") diagnostics.push(resolved.failure.message)
      return
    }
    const baseDir = resolved.success
    if (boundary && !isWithinWorkspace(paths, boundary, baseDir)) {
      diagnostics.push(`Skipping skill directory outside ${boundary}: ${directory}`)
      return
    }
    if (visited.has(baseDir)) return
    visited.add(baseDir)
    const entries = yield* Effect.result(fs.readDirectoryEntries(baseDir))
    if (Result.isFailure(entries)) {
      if (entries.failure._tag === "EnvironmentError") return yield* entries.failure
      diagnostics.push(entries.failure.message)
      return
    }
    if (entries.success.some((entry) => entry.name === "SKILL.md")) {
      const path = paths.join(baseDir, "SKILL.md")
      const result = yield* Effect.result(reader.discover(path))
      if (Result.isFailure(result)) {
        if (result.failure._tag === "EnvironmentError") return yield* result.failure
        diagnostics.push(result.failure.message)
        return
      }
      const metadata = result.success
      const selected = byName.get(metadata.name)
      if (!selected) {
        byName.set(metadata.name, { ...metadata, path, baseDir })
      } else if (options.warnOnConflict) {
        diagnostics.push(`Duplicate skill "${metadata.name}": using ${selected.path}, ignoring ${path}`)
      }
      return
    }
    const children = entries.success
      .filter((entry) =>
        !entry.name.startsWith(".") && entry.name !== "node_modules" &&
        (entry.type === "Directory" || entry.type === "SymbolicLink")
      )
      .map((entry) => entry.name)
      .sort()
    const tree = kind === "nested" ? boundary : baseDir
    for (const name of children) yield* scan(paths.join(baseDir, name), tree, "nested")
  })

  // First valid definition wins. Pick it before filtering by caller or catalog budget.
  for (let directory = cwd;; directory = paths.dirname(directory)) {
    for (const prefix of [".agents", ".claude", ".opencode", ".pi"]) {
      yield* scan(paths.join(directory, prefix, "skills"), root, "default")
    }
    if (directory === root) break
  }
  for (const path of options.directories ?? []) {
    yield* scan(paths.resolve(root, path), paths.isAbsolute(path) ? undefined : root, "configured")
  }

  const catalog = [...byName.values()].sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))
  const permitted = catalog.filter((skill) => !skill.disableModelInvocation)

  const load = Effect.fnUntraced(function*(name: string, caller: "model" | "user") {
    const skill = byName.get(name)
    if (!skill || (caller === "model" ? skill.disableModelInvocation : !skill.userInvocable)) {
      return yield* new SkillError({ message: `Unknown or unavailable skill: ${name}` })
    }
    const { metadata, content } = yield* reader.load(skill.path)
    if (
      metadata.name !== name || metadata.description !== skill.description ||
      metadata.disableModelInvocation !== skill.disableModelInvocation ||
      metadata.userInvocable !== skill.userInvocable ||
      metadata.autoinvoke !== skill.autoinvoke
    ) {
      return yield* new SkillError({ message: `Skill metadata changed, reload the plugin: ${skill.path}` })
    }
    return { name, path: skill.path, baseDir: skill.baseDir, content, ...yield* resources(skill.baseDir) }
  })
  return { catalog, diagnostics, permitted, load, bindingId: binding.bindingId }
})
