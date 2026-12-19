import { AgentEvents, type ModelStep } from "@etsc/agent-runtime/agent-loop"
import { type ToolCall, type ToolError, ToolEvents } from "@etsc/agent-runtime/tools"
import type { Events } from "@etsc/event"
import { Effect } from "effect"

export function checkRuntimeEvents(
  events: Events.Events,
  tools: Events.Events<ToolEvents>,
  call: ToolCall
): Effect.Effect<void, ToolError> {
  void events.on(AgentEvents.PreStep, (step: ModelStep) => Effect.log(step.session.id))
  void events.on("etsc/agent/request-error", ({ error }) => Effect.log(error))
  void events.on("etsc/tools/pre-execute", (call) => Effect.log(call.name))
  // @ts-expect-error A tool call needs a name.
  void events.emit(ToolEvents.PreExecute, { input: {} })
  // @ts-expect-error Hook failures must be ToolError.
  void events.on("etsc/tools/pre-execute", () => Effect.fail("wrong error"))
  // @ts-expect-error This program never imports the optional permissions plugin.
  void events.on("etsc/approval/requested", () => Effect.void)
  // @ts-expect-error An explicit local map remains narrow after merging.
  void tools.on("etsc/agent/pre-step", () => Effect.void)
  return events.serial(ToolEvents.PreExecute, call)
}
