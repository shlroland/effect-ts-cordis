import { makeTool, ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Context, Effect, Layer, Schema } from "effect"
import { makeWorkspacePermission } from "../workspace/Permission.ts"
import { workspaceDependencies } from "../workspace/Workspace.ts"
import { Ripgrep } from "./Ripgrep.ts"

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
    const { cwd: configuredCwd, rgPath, timeoutMs = 15_000, maxMatches = 100, maxOutputBytes = 50 * 1024 } =
      yield* Schema
        .decodeUnknownEffect(
          Options
        )(entry.config === undefined ? {} : entry.config)
    const { cwd, file } = yield* makeWorkspacePermission(configuredCwd)
    const tools = yield* Tools
    const services = yield* Layer.build(Ripgrep.layer({ cwd, rgPath, timeoutMs })).pipe(
      Effect.mapError((error) => new ToolError({ message: error.message }))
    )
    const ripgrep = Context.get(services, Ripgrep)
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
  }).pipe(Plugin.requires([Tools, ...workspaceDependencies(entry.config)]))
