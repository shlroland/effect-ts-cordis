import { type Agent, Agents } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Model } from "./Model.ts"
import { Uppercase } from "./Uppercase.ts"

export const Application = Plugin.service("example/application")<{ readonly agent: Agent; readonly toolName: string }>()

export const ApplicationLive = Plugin.effect(Application, function*() {
  const agents = yield* Agents
  const selection = yield* Model
  const tool = yield* Uppercase
  const agent = yield* agents.create(selection)
  return { agent, toolName: tool.name }
}).pipe(Plugin.requires([Agents, Model, Uppercase]))
