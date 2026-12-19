import { makeTool, ToolError, type ToolPermission, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { makeWorkspacePermission } from "../workspace/Permission.ts"
import { bindingDependencies, BoundEnvironment, workspaceDependencies } from "../workspace/Workspace.ts"
import { makeShellRunner, ShellOptions as RunnerOptions, type ShellRunner } from "./ShellRunner.ts"

const Options = Schema.Struct({
  ...RunnerOptions.fields,
  environment: BoundEnvironment,
  cwd: Schema.optional(Schema.NonEmptyString)
})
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
      `Run a non-interactive command in ${runner.cwd} using ${runner.shellPath}. Returns combined stdout and stderr and the exit code. Large output returns a tail preview ${
        runner.sharesHostPaths ? "and a path to the full log" : "only"
      }. Commands stop on timeout (by default ${runner.timeoutMs} ms).`,
    inputSchema: Schema.toStandardSchemaV1(ShellInput),
    run: (input) => runner.run(input).pipe(Effect.mapError((error) => new ToolError({ message: error.message })))
  })

export const shellToolsPlugin = (options: ShellOptions = {}) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(Options)(entry.config === undefined ? {} : entry.config)
    const { cwd, shell, binding } = yield* makeWorkspacePermission(config)
    const tools = yield* Tools
    const runner = yield* makeShellRunner({ ...config, cwd }, binding).pipe(
      Effect.mapError((error) => new ToolError({ message: error.message }))
    )
    yield* tools.register(makeShellTool(runner, shell))
  }).pipe(Plugin.requires([Tools, ...bindingDependencies(entry.config), ...workspaceDependencies(entry.config)]))
