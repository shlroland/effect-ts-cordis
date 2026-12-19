import { type Events, MountSettings, Plugin } from "@etsc/core"
import { Effect } from "effect"

export const Ping = Plugin.service("standalone/ping")<{ ping: () => string }>()
export const settings = MountSettings.isolate(MountSettings.make(), Ping.pluginKey, "standalone")

export function checkCoreEvents(events: Events.Events): void {
  // @ts-expect-error Installing a plugin does not import its event declarations.
  void events.on("etsc/tools/pre-execute", () => Effect.void)
  // @ts-expect-error Core does not inject permission events.
  void events.on("etsc/approval/requested", () => Effect.void)
}
