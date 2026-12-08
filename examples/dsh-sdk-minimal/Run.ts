import { runDshProfile } from "../DshProfile.ts"

if (import.meta.main) {
  await runDshProfile({
    dir: import.meta.dir,
    name: "sdk-minimal",
    requiredServices: ["sdkSessionActivation"]
  }, process.argv.slice(2))
}
