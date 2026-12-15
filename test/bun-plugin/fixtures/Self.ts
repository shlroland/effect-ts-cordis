import { Plugin } from "@etsc/bun-plugin/auto"

const loop = Plugin.service("fixture/self")<string>()
export const graph = Plugin.effect(loop, function*() {
  return yield* loop
})
