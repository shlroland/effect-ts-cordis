import { boot } from "@etsc/app-boot"
import { Effect } from "effect"

await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const { launched, mounts } = yield* boot({ profileDir: process.argv[2] ?? import.meta.dir })
  yield* Effect.log(`Started ${launched.root.name} with ${mounts.size} plugin entries`)
})))
