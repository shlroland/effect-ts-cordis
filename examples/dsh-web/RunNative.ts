import { bootDsh } from "@etsc/app-boot"
import { Effect, Logger } from "effect"
import { join, resolve } from "node:path"
import { nativeWebRuntime } from "../mixed-runtime/WebRuntime.ts"

if (import.meta.main) {
  const [anchor, ...args] = process.argv.slice(2)
  if (!anchor) {
    process.stderr.write("Usage: bun examples/dsh-web/RunNative.ts <installation/package.json> [web options]\n")
    process.exitCode = 1
  } else {
    const installAnchor = resolve(anchor)
    const run = Effect.gen(function*() {
      const { awaitExit } = yield* bootDsh({
        profileDir: join(import.meta.dir, "profile"),
        name: "web",
        installAnchor,
        useDshLoader: true,
        args,
        overlayPaths: [join(import.meta.dir, "native.patch.yml")],
        catalog: new Map([["etsc-web-agent", () => nativeWebRuntime(installAnchor)]]),
        requiredServices: ["webStartup", "webServer", "webApp", "clientModules", "etscWebAgent"]
      })
      return yield* awaitExit
    }).pipe(Effect.catchTag("DshStartupExit", ({ code }) => Effect.succeed(code)))
    try {
      process.exitCode = await Effect.runPromise(
        Effect.scoped(run).pipe(Effect.provideService(Logger.LogToStderr, true))
      )
    } catch (error) {
      process.stderr.write(`${String(error)}\n`)
      process.exitCode = 1
    }
  }
}
