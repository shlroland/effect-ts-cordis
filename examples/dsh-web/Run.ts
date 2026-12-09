import { runDshProfile } from "../DshProfile.ts"

if (import.meta.main) {
  await runDshProfile({
    dir: import.meta.dir,
    name: "web",
    useDshLoader: true,
    requiredServices: ["webStartup", "webServer", "webApp", "clientModules"]
  }, process.argv.slice(2))
}
