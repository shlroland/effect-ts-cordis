import { makeTool, ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { makeWorkspacePermission } from "../workspace/Permission.ts"
import { bindingDependencies, BoundEnvironment, workspaceDependencies } from "../workspace/Workspace.ts"
import { makeRipgrepWith } from "./Ripgrep.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const SearchInput = Schema.Struct({
  pattern: Schema.NonEmptyString,
  path: Schema.optional(Schema.NonEmptyString),
  glob: Schema.optional(Schema.NonEmptyString),
  literal: Schema.optional(Schema.Boolean),
  caseSensitive: Schema.optional(Schema.Boolean),
  limit: Schema.optional(PositiveInt)
})

const Options = Schema.Struct({
  environment: BoundEnvironment,
  cwd: Schema.optional(Schema.NonEmptyString),
  rgPath: Schema.optional(Schema.NonEmptyString),
  timeoutMs: Schema.optional(PositiveInt),
  maxMatches: Schema.optional(PositiveInt),
  maxOutputBytes: Schema.optional(PositiveInt)
})
export type SearchOptions = typeof Options.Type

export const searchToolsPlugin = (options: SearchOptions = {}) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(Options)(entry.config === undefined ? {} : entry.config)
    const { rgPath, timeoutMs = 15_000, maxMatches = 100, maxOutputBytes = 50 * 1024 } = config
    const { cwd, file, binding } = yield* makeWorkspacePermission(config)
    const tools = yield* Tools
    const ripgrep = yield* makeRipgrepWith({ cwd, rgPath, timeoutMs }, binding).pipe(
      Effect.mapError((error) => new ToolError({ message: error.message }))
    )
    yield* tools.register(makeTool({
      name: "search",
      permission: file("search"),
      description:
        `Search file contents in ${cwd} with a ripgrep regular expression, or exact text with literal. Narrow with path or glob. Returns up to ${maxMatches} matching lines with paths and 1-based line numbers for read.`,
      inputSchema: Schema.toStandardSchemaV1(SearchInput),
      parallelSafe: true,
      run: (input) =>
        ripgrep.search({ ...input, limit: Math.min(input.limit ?? maxMatches, maxMatches), maxOutputBytes }).pipe(
          Effect.mapError((error) => new ToolError({ message: error.message }))
        )
    }))
  }).pipe(Plugin.requires([Tools, ...bindingDependencies(entry.config), ...workspaceDependencies(entry.config)]))
