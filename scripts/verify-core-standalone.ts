import { MountSettings, Plugin } from "@etsc/core"

export const Ping = Plugin.service("standalone/ping")<{ ping: () => string }>()
export const settings = MountSettings.isolate(MountSettings.make(), Ping.pluginKey, "standalone")
