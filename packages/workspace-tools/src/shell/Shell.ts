import { makeTool, ToolError, type ToolPermission, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Context, Effect, Layer, Schema } from "effect"
import { makeWorkspacePermission } from "../workspace/Permission.ts"
import { workspaceDependencies } from "../workspace/Workspace.ts"
import { ShellOptions as RunnerOptions, ShellRunner } from "./ShellRunner.ts"

const Options = Schema.Struct({ ...RunnerOptions.fields, cwd: Schema.optional(Schema.NonEmptyString) })
export type ShellOptions = typeof Options.Type

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const ShellInput = Schema.Struct({
  command: Schema.NonEmptyString,
  timeoutMs: Schema.optional(PositiveInt)
})

const makeShellTool = (runner: typeof ShellRunner.Service, permission: ToolPermission<typeof ShellInput.Type>) =>
  makeTool({
    name: "shell",
    permission,
    description:
      `Run a non-interactive command in ${runner.cwd} using ${runner.shellPath}. Returns combined stdout and stderr and the exit code. Large output returns a tail preview and a path to the full log. Commands stop on timeout (by default ${runner.timeoutMs} ms).`,
    inputSchema: Schema.toStandardSchemaV1(ShellInput),
    run: (input) => runner.run(input).pipe(Effect.mapError((error) => new ToolError({ message: error.message })))
  })

export const shellToolsPlugin = (options: ShellOptions = {}) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(Options)(entry.config === undefined ? {} : entry.config)
    const { cwd, shell } = yield* makeWorkspacePermission(config.cwd)
    const tools = yield* Tools
    const services = yield* Layer.build(ShellRunner.layer({ ...config, cwd })).pipe(
      Effect.mapError((error) => new ToolError({ message: error.message }))
    )
    yield* tools.register(makeShellTool(Context.get(services, ShellRunner), shell))
  }).pipe(Plugin.requires([Tools, ...workspaceDependencies(entry.config)]))
