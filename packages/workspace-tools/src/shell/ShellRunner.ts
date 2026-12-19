import { Context, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { captureShellOutput } from "./ShellOutput.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
export const ShellOptions = Schema.Struct({
  cwd: Schema.NonEmptyString,
  shellPath: Schema.optional(Schema.NonEmptyString),
  timeoutMs: Schema.optional(PositiveInt),
  maxOutputBytes: Schema.optional(PositiveInt),
  maxOutputLines: Schema.optional(PositiveInt)
})
export type ShellOptions = typeof ShellOptions.Type

export class ShellRunError extends Schema.TaggedError<ShellRunError>()("ShellRunError", {
  message: Schema.String
}) {}

type ShellRequest = { readonly command: string; readonly timeoutMs?: number | undefined }
type ShellOutput = ReturnType<ReturnType<typeof captureShellOutput>["result"]>
type ShellResult =
  & ShellOutput
  & ({ readonly status: "exited"; readonly exitCode: number } | { readonly status: "timed-out" })

export class ShellRunner extends Context.Service<ShellRunner, {
  readonly cwd: string
  readonly shellPath: string
  readonly timeoutMs: number
  readonly run: (request: ShellRequest) => Effect.Effect<ShellResult, ShellRunError>
}>()("@etsc/workspace-tools/ShellRunner") {
  static readonly layer = (options: ShellOptions) => Layer.effect(ShellRunner, makeShellRunner(options))
}

const makeShellRunner = Effect.fnUntraced(function*(options: ShellOptions) {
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
  if (!paths.isAbsolute(cwd)) return yield* new ShellRunError({ message: "cwd must be absolute" })
  if (!paths.isAbsolute(shellPath)) return yield* new ShellRunError({ message: "shellPath must be absolute" })
  const outputDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "etsc-shell-" }).pipe(
    Effect.mapError((error) => new ShellRunError({ message: `Cannot prepare shell logs: ${error.message}` }))
  )

  const run = ({ command, timeoutMs = defaultTimeout }: ShellRequest): Effect.Effect<ShellResult, ShellRunError> =>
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
      if (Option.isNone(exitCode)) return { status: "timed-out" as const, ...output.result(false) }
      return { status: "exited" as const, exitCode: exitCode.value, ...output.result(true) }
    }).pipe(Effect.mapError((error) => new ShellRunError({ message: `Cannot run shell in ${cwd}: ${error.message}` })))

  return ShellRunner.of({ cwd, shellPath, timeoutMs: defaultTimeout, run })
})
