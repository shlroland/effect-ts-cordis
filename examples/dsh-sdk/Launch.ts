import { bootDsh, DshStartupError } from "@etsc/app-boot"
import { Effect, Logger } from "effect"
import { join, resolve } from "node:path"

const run = Effect.fnUntraced(function*(
  exampleDir: string,
  name: string,
  installAnchor: string,
  args: ReadonlyArray<string>
) {
  const overlayPaths: Array<string> = []
  let consumed = 0
  while (args[consumed] === "--patch") {
    const file = args[consumed + 1]
    if (file === undefined || file === "" || file.startsWith("--")) {
      return yield* new DshStartupError({ message: "--patch requires a file path" })
    }
    overlayPaths.push(file)
    consumed += 2
  }
  if (args[consumed] === "--") consumed += 1
  const { awaitExit } = yield* bootDsh({
    profileDir: join(exampleDir, "profile"),
    name,
    installAnchor,
    args: args.slice(consumed),
    overlayPaths,
    requiredServices: ["sdkSessionActivation"]
  })
  return yield* awaitExit
}, Effect.catchTag("DshStartupExit", ({ code }) => Effect.succeed(code)))

export async function runSdkProfile(exampleDir: string, name: string, argv: ReadonlyArray<string>) {
  const [anchor, ...args] = argv
  if (anchor === undefined) {
    process.stderr.write(
      `Usage: bun examples/dsh-${name}/Run.ts <installation/package.json> [--patch <file>] [--help]\n`
    )
    process.exitCode = 1
    return
  }
  try {
    process.exitCode = await Effect.runPromise(
      Effect.scoped(run(exampleDir, name, resolve(anchor), args)).pipe(Effect.provideService(Logger.LogToStderr, true))
    )
  } catch (error) {
    process.stderr.write(`${String(error)}\n`)
    process.exitCode = 1
  }
}
