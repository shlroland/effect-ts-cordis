import { Plugin } from "@etsc/core"
import { Effect } from "effect"

export const Store = Plugin.service("fixture/store")<string>()

export const readStore = Effect.fnUntraced(function*() {
  return yield* Store
})
