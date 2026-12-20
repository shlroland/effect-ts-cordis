import { packageManager } from "../package.json"

if (`bun@${Bun.version}` !== packageManager) {
  process.stderr.write(
    `Expected ${packageManager}, found bun@${Bun.version}. Run "mise install bun" and retry with "mise exec -- bun".\n`
  )
  process.exit(1)
}
