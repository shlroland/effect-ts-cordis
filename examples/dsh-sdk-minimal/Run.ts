import { bootDsh } from "@etsc/app-boot"
import { Effect, Logger } from "effect"
import { join, resolve } from "node:path"

const run = Effect.fnUntraced(function*(installAnchor: string, args: ReadonlyArray<string>) {
  const { awaitExit } = yield* bootDsh({
    profileDir: join(import.meta.dir, "profile"),
    name: "sdk-minimal",
    installAnchor,
    args,
    requiredServices: ["sdkSessionActivation"]
  })
  return yield* awaitExit
}, Effect.catchTag("DshStartupExit", ({ code }) => Effect.succeed(code)))

if (import.meta.main) {
  const [anchor, ...args] = process.argv.slice(2)
  if (anchor === undefined) {
    process.stderr.write("Usage: bun examples/dsh-sdk-minimal/Run.ts <installation/package.json>\n")
    process.exitCode = 1
  } else {
    try {
      process.exitCode = await Effect.runPromise(
        Effect.scoped(run(resolve(anchor), args)).pipe(Effect.provideService(Logger.LogToStderr, true))
      )
    } catch (error) {
      process.stderr.write(`${String(error)}\n`)
      process.exitCode = 1
    }
  }
}
