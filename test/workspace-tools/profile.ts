import type { Instance } from "@etsc/core"
import { Effect, Stream } from "effect"

// The loader can return with plugins held on a dependency. These profiles require every plugin.
export const awaitProfile = Effect.fnUntraced(function*(root: Instance.Instance) {
  for (const slot of yield* root.children) {
    for (const plugin of yield* slot.children) {
      yield* plugin.states.pipe(
        Stream.filter(({ status }) => status === "Active"),
        Stream.runHead,
        Effect.timeout("2 seconds")
      )
    }
  }
})
