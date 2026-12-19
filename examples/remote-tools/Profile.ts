import { Permission } from "@etsc/agent-permissions"
import { ToolError, Tools } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { PluginActivationTimeout } from "@etsc/loader"
import { Effect, Option, Stream } from "effect"
import { join } from "node:path"

export const openProfile = Effect.fn("RemoteTools.openProfile")(function*(profile: "mcp" | "web") {
  const within = profile === "mcp" ? "65 seconds" : yield* PluginActivationTimeout
  const { launched } = yield* boot({ profileDir: join(import.meta.dir, profile) }).pipe(
    Effect.provideService(PluginActivationTimeout, within)
  )
  for (const slot of yield* launched.root.children) {
    for (const plugin of yield* slot.children) {
      const state = yield* plugin.states.pipe(
        Stream.filter(({ status }) => status === "Active" || status === "Failed" || status === "Disposed"),
        Stream.runHead,
        Effect.timeout(within)
      )
      if (Option.isNone(state) || state.value.status !== "Active") {
        return yield* new ToolError({ message: `Failed to start ${plugin.name}` })
      }
    }
  }
  yield* launched.registry.get(Permission)
  const tools = yield* launched.registry.get(Tools)
  return yield* tools.snapshot
})
