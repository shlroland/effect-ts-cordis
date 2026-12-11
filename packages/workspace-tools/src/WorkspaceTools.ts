import { Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Schema } from "effect"
import { makeEditTool } from "./Edit.ts"
import { makeFileMutation } from "./FileMutation.ts"
import { makeReadTool, ReadOptions } from "./Read.ts"
import { makeWriteTool } from "./Write.ts"

export const workspaceToolsPlugin = (options: ReadOptions) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(ReadOptions)(entry.config)
    const tools = yield* Tools
    yield* tools.register(yield* makeReadTool(config))
    const mutate = yield* makeFileMutation(config.cwd)
    yield* tools.register(makeWriteTool(config.cwd, mutate))
    yield* tools.register(makeEditTool(config.cwd, mutate))
  }).pipe(Plugin.requires(Tools))
