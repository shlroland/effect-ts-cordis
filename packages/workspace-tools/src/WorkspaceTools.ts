import { ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { makeEditTool } from "./mutation/Edit.ts"
import { makeFileMutation } from "./mutation/FileMutation.ts"
import { makeWriteTool } from "./mutation/Write.ts"
import { makeReaderWith, ReadOptions } from "./read/FileReader.ts"
import { makeReadTool } from "./read/Read.ts"
import { makeWorkspacePermission } from "./workspace/Permission.ts"
import { bindingDependencies, BoundEnvironment, workspaceDependencies } from "./workspace/Workspace.ts"

const Options = Schema.Struct({
  ...ReadOptions.fields,
  environment: BoundEnvironment,
  cwd: Schema.optional(Schema.NonEmptyString)
})
export type WorkspaceToolsOptions = typeof Options.Type

export const workspaceToolsPlugin = (options: WorkspaceToolsOptions = {}) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(Options)(entry.config === undefined ? {} : entry.config)
    const { cwd, file, binding, access } = yield* makeWorkspacePermission(config)
    const tools = yield* Tools
    const reader = yield* makeReaderWith({ ...config, cwd }, binding).pipe(
      Effect.mapError((error) => new ToolError({ message: error.message }))
    )
    yield* tools.register(makeReadTool(reader, file("read")))
    const mutate = yield* makeFileMutation(cwd, binding.path, access)
    yield* tools.register(makeWriteTool(cwd, mutate, file("edit")))
    yield* tools.register(makeEditTool(cwd, mutate, file("edit")))
  }).pipe(Plugin.requires([Tools, ...bindingDependencies(entry.config), ...workspaceDependencies(entry.config)]))
