import { type Binding, operationErrorMessage } from "@etsc/environment"
import { Context, Effect, FileSystem, Layer, Option, Schema, Stream } from "effect"
import { localBinding } from "../workspace/Workspace.ts"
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
  readonly sharesHostPaths: boolean
  readonly cwd: string
  readonly shellPath: string
  readonly timeoutMs: number
  readonly run: (request: ShellRequest) => Effect.Effect<ShellResult, ShellRunError>
}>()("@etsc/workspace-tools/ShellRunner") {
  static readonly layer = (options: ShellOptions) =>
    Layer.effect(ShellRunner, Effect.flatMap(localBinding, (binding) => makeShellRunner(options, binding)))
}

export const makeShellRunner = Effect.fnUntraced(function*(options: ShellOptions, binding: Binding) {
  if (!binding.modes.includes("merged")) {
    return yield* new ShellRunError({ message: "Shell requires merged process output" })
  }
  const sharesHostPaths = binding.sharesHostPaths === true
  const fs = yield* FileSystem.FileSystem
  const paths = binding.path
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
      const output = captureShellOutput(fs, outputDirectory, maxOutputBytes, maxOutputLines, sharesHostPaths)
      const exitCode = yield* Effect.scoped(
        Effect.gen(function*() {
          const child = yield* binding.spawn({ command: shellPath, args: ["-c", command], cwd, output: "merged" })
          if (child.output.mode !== "merged") return yield* new ShellRunError({ message: "Expected merged output" })
          const [code] = yield* Effect.all([
            child.exitCode,
            Stream.runForEach(child.output.all, output.collect)
          ], { concurrency: "unbounded" })
          return code
        }).pipe(Effect.timeoutOption(timeoutMs))
      )
      if (Option.isNone(exitCode)) return { status: "timed-out" as const, ...output.result(false) }
      return { status: "exited" as const, exitCode: exitCode.value, ...output.result(true) }
    }).pipe(Effect.mapError((error) =>
      new ShellRunError({
        message: `Cannot run shell in ${cwd}: ${
          error instanceof ShellRunError ? error.message : operationErrorMessage(error)
        }`
      })
    ))

  return ShellRunner.of({ sharesHostPaths, cwd, shellPath, timeoutMs: defaultTimeout, run })
})
