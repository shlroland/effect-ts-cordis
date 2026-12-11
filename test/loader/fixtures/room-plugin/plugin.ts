import { Plugin } from "@etsc/core"
import type { PluginFactory } from "@etsc/loader"

const Room = Plugin.service("room")<{ readonly id: string }>()

export const plugin: PluginFactory = (entry) =>
  Plugin.effect(Room, function*() {
    return { id: entry.id }
  })
