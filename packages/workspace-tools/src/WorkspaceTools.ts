import { ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Context, Effect, Layer, Schema } from "effect"
import { makeEditTool } from "./mutation/Edit.ts"
import { makeFileMutation } from "./mutation/FileMutation.ts"
import { makeWriteTool } from "./mutation/Write.ts"
import { FileReader, ReadOptions } from "./read/FileReader.ts"
import { makeReadTool } from "./read/Read.ts"
import { Workspace, workspaceDependencies } from "./workspace/Workspace.ts"

const Options = Schema.Struct({ ...ReadOptions.fields, cwd: Schema.optional(Schema.NonEmptyString) })
export type WorkspaceToolsOptions = typeof Options.Type

export const workspaceToolsPlugin = (options: WorkspaceToolsOptions = {}) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(Options)(entry.config === undefined ? {} : entry.config)
    const cwd = config.cwd ?? (yield* Workspace).cwd
    const tools = yield* Tools
    const services = yield* Layer.build(FileReader.layer({ ...config, cwd })).pipe(
      Effect.mapError((error) => new ToolError({ message: error.message }))
    )
    yield* tools.register(makeReadTool(Context.get(services, FileReader)))
    const mutate = yield* makeFileMutation(cwd)
    yield* tools.register(makeWriteTool(cwd, mutate))
    yield* tools.register(makeEditTool(cwd, mutate))
  }).pipe(Plugin.requires([Tools, ...workspaceDependencies(entry.config)]))
