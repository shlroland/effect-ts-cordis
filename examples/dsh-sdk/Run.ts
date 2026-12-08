import { runSdkProfile } from "./Launch.ts"

if (import.meta.main) {
  await runSdkProfile(import.meta.dir, "sdk", process.argv.slice(2))
}
