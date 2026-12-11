import { Plugin } from "@etsc/core"

export const Ping = Plugin.service("standalone/ping")<{ ping: () => string }>()
