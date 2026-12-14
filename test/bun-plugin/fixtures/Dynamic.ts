import { Plugin } from "@etsc/bun-plugin/auto"

const lookup = (key: string) => Plugin.service(key)<string>()
const dynamic = lookup("fixture/dynamic")
export const graph = Plugin.gen(function*() {
  return yield* dynamic
})
