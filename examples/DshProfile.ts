import { bootDsh, DshStartupError } from "@etsc/app-boot"
import { Effect, Logger } from "effect"
import { join, resolve } from "node:path"

interface ProfileLaunch {
  readonly dir: string
  readonly name: string
  readonly requiredServices: ReadonlyArray<string>
  readonly useDshLoader?: boolean
}

const run = Effect.fnUntraced(function*(
  profile: ProfileLaunch,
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
    profileDir: join(profile.dir, "profile"),
    name: profile.name,
    installAnchor,
    args: args.slice(consumed),
    overlayPaths,
    requiredServices: profile.requiredServices,
    ...(profile.useDshLoader === true ? { useDshLoader: true } : {})
  })
  return yield* awaitExit
}, Effect.catchTag("DshStartupExit", ({ code }) => Effect.succeed(code)))

export async function runDshProfile(profile: ProfileLaunch, argv: ReadonlyArray<string>) {
  const [anchor, ...args] = argv
  if (anchor === undefined || anchor === "") {
    process.stderr.write(
      `Usage: bun examples/dsh-${profile.name}/Run.ts <installation/package.json> [--patch <file>] [--help]\n`
    )
    process.exitCode = 1
    return
  }
  const installAnchor = resolve(anchor)
  try {
    if (!(await Bun.file(installAnchor).exists())) {
      throw new DshStartupError({
        message:
          `Installation manifest does not exist: ${installAnchor}\nInstall the official bundles first and pass their installation package.json.`
      })
    }
    process.exitCode = await Effect.runPromise(
      Effect.scoped(run(profile, installAnchor, args)).pipe(Effect.provideService(Logger.LogToStderr, true))
    )
  } catch (error) {
    process.stderr.write(`${String(error)}\n`)
    process.exitCode = 1
  }
}
