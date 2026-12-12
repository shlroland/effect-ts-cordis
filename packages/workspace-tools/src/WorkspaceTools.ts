import { ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Context, Effect, Layer, Schema } from "effect"
import { makeEditTool } from "./mutation/Edit.ts"
import { makeFileMutation } from "./mutation/FileMutation.ts"
import { makeWriteTool } from "./mutation/Write.ts"
import { FileReader, ReadOptions } from "./read/FileReader.ts"
import { makeReadTool } from "./read/Read.ts"

export const workspaceToolsPlugin = (options: ReadOptions) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(ReadOptions)(entry.config)
    const tools = yield* Tools
    const services = yield* Layer.build(FileReader.layer(config)).pipe(
      Effect.mapError((error) => new ToolError({ message: error.message }))
    )
    yield* tools.register(makeReadTool(Context.get(services, FileReader)))
    const mutate = yield* makeFileMutation(config.cwd)
    yield* tools.register(makeWriteTool(config.cwd, mutate))
    yield* tools.register(makeEditTool(config.cwd, mutate))
  }).pipe(Plugin.requires(Tools))
