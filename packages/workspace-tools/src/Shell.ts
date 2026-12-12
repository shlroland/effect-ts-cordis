import { makeTool, ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, FileSystem, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { captureShellOutput } from "./ShellOutput.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const ShellInput = Schema.Struct({
  command: Schema.NonEmptyString,
  timeoutMs: Schema.optional(PositiveInt)
})
const Options = Schema.Struct({
  cwd: Schema.NonEmptyString,
  shellPath: Schema.optional(Schema.NonEmptyString),
  timeoutMs: Schema.optional(PositiveInt),
  maxOutputBytes: Schema.optional(PositiveInt),
  maxOutputLines: Schema.optional(PositiveInt)
})
export type ShellOptions = typeof Options.Type

const makeShellTool = Effect.fnUntraced(function*(options: ShellOptions) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const {
    cwd,
    shellPath = "/bin/sh",
    timeoutMs: defaultTimeout = 120_000,
    maxOutputBytes = 50 * 1024,
    maxOutputLines = 2000
  } = options
  if (!paths.isAbsolute(cwd)) return yield* new ToolError({ message: "cwd must be absolute" })
  if (!paths.isAbsolute(shellPath)) return yield* new ToolError({ message: "shellPath must be absolute" })
  const outputDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "etsc-shell-" }).pipe(
    Effect.mapError((error) => new ToolError({ message: `Cannot prepare shell logs: ${error.message}` }))
  )

  return makeTool({
    name: "shell",
    description:
      `Run a non-interactive command in ${cwd} using ${shellPath}. Returns combined stdout and stderr and the exit code. Large output returns a tail preview and a path to the full log. Commands stop on timeout (by default ${defaultTimeout} ms).`,
    inputSchema: Schema.toStandardSchemaV1(ShellInput),
    run: ({ command, timeoutMs = defaultTimeout }) =>
      Effect.gen(function*() {
        const output = captureShellOutput(fs, outputDirectory, maxOutputBytes, maxOutputLines)
        const exitCode = yield* Effect.scoped(
          Effect.gen(function*() {
            const child = yield* spawner.spawn(ChildProcess.make(shellPath, ["-c", command], {
              cwd,
              stdin: "ignore",
              forceKillAfter: "1 second"
            }))
            const [code] = yield* Effect.all([
              child.exitCode,
              Stream.runForEach(child.all, output.collect)
            ], { concurrency: "unbounded" })
            return code
          }).pipe(Effect.timeoutOption(timeoutMs))
        )
        if (Option.isNone(exitCode)) return { status: "timed-out", ...output.result(false) }
        return { status: "exited", exitCode: exitCode.value, ...output.result(true) }
      }).pipe(Effect.mapError((error) => new ToolError({ message: `Cannot run shell in ${cwd}: ${error.message}` })))
  })
})

export const shellToolsPlugin = (options: ShellOptions) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(Options)(entry.config)
    const tools = yield* Tools
    yield* tools.register(yield* makeShellTool(config))
  }).pipe(Plugin.requires(Tools))
