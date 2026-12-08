import { runSdkProfile } from "../dsh-sdk/Launch.ts"

if (import.meta.main) {
  await runSdkProfile(import.meta.dir, "sdk-minimal", process.argv.slice(2))
}
