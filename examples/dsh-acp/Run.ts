import { runDshProfile } from "../DshProfile.ts"

if (import.meta.main) {
  await runDshProfile({
    dir: import.meta.dir,
    name: "acp",
    requiredServices: ["acpAppStartup"]
  }, process.argv.slice(2))
}
