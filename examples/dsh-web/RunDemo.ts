import { bootDsh } from "@etsc/app-boot"
import { Effect, Logger } from "effect"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { runtimeDemo } from "./demo/Runtime.ts"

const run = Effect.fnUntraced(function*(argv: ReadonlyArray<string>) {
  const profileDir = join(import.meta.dirname, "demo")
  const anchor = argv[0]?.startsWith("-") ? undefined : argv[0]
  const { awaitExit } = yield* bootDsh({
    profileDir,
    name: "web",
    installAnchor: anchor ? resolve(anchor) : join(profileDir, "package.json"),
    useDshLoader: true,
    args: anchor ? argv.slice(1) : argv,
    catalog: new Map([["etsc-runtime-demo", () => runtimeDemo]]),
    requiredServices: [
      "webStartup",
      "webServer",
      "webApp",
      "clientModules",
      "agents",
      "agentLoop",
      "agentPresets",
      "ptcRuntime",
      "etscPing",
      "etscWebPanel"
    ]
  })
  return yield* awaitExit
}, Effect.catchTag("DshStartupExit", ({ code }) => Effect.succeed(code)))

if (import.meta.main) {
  process.env.DSH_HOME ??= join(homedir(), ".local", "share", "etsc", "dsh-web-demo", "home")
  process.env.DSH_TELEMETRY_MODE ??= "DISABLED"
  try {
    process.exitCode = await Effect.runPromise(
      Effect.scoped(run(process.argv.slice(2))).pipe(Effect.provideService(Logger.LogToStderr, true))
    )
  } catch (error) {
    process.stderr.write(`${String(error)}\n`)
    process.exitCode = 1
  }
}
