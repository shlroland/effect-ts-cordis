import { makeTool, ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Context, Effect, Layer, Schema } from "effect"
import { ShellOptions, ShellRunner } from "./ShellRunner.ts"

export { type ShellOptions } from "./ShellRunner.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const ShellInput = Schema.Struct({
  command: Schema.NonEmptyString,
  timeoutMs: Schema.optional(PositiveInt)
})

const makeShellTool = (runner: typeof ShellRunner.Service) =>
  makeTool({
    name: "shell",
    description:
      `Run a non-interactive command in ${runner.cwd} using ${runner.shellPath}. Returns combined stdout and stderr and the exit code. Large output returns a tail preview and a path to the full log. Commands stop on timeout (by default ${runner.timeoutMs} ms).`,
    inputSchema: Schema.toStandardSchemaV1(ShellInput),
    run: (input) => runner.run(input).pipe(Effect.mapError((error) => new ToolError({ message: error.message })))
  })

export const shellToolsPlugin = (options: ShellOptions) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(ShellOptions)(entry.config)
    const tools = yield* Tools
    const services = yield* Layer.build(ShellRunner.layer(config)).pipe(
      Effect.mapError((error) => new ToolError({ message: error.message }))
    )
    yield* tools.register(makeShellTool(Context.get(services, ShellRunner)))
  }).pipe(Plugin.requires(Tools))
