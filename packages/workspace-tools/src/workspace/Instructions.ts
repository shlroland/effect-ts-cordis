import { ContextMessages, SessionError, type SessionEvent } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { makeInstructionResolver } from "./InstructionResolver.ts"
import { Workspace } from "./Workspace.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Options = Schema.Struct({
  instructions: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  maxFileBytes: Schema.optional(PositiveInt),
  maxTotalBytes: Schema.optional(PositiveInt)
})
export type WorkspaceInstructionsOptions = typeof Options.Type

const hasPath = Schema.is(Schema.Struct({ path: Schema.String }))

function touchedFiles(history: ReadonlyArray<SessionEvent>) {
  const targets = new Set<string>()
  for (const event of history) {
    if (
      event.kind === "tool-result" &&
      (event.name === "read" || event.name === "write" || event.name === "edit") &&
      event.result.kind === "success" && hasPath(event.result.value)
    ) {
      targets.add(event.result.value.path)
    }
  }
  return targets
}

export const workspaceInstructionsPlugin = (options: WorkspaceInstructionsOptions = {}) => plugin({ config: options })

export const plugin = (entry: { readonly config?: unknown }) =>
  Plugin.gen(function*() {
    const options = yield* Schema.decodeUnknownEffect(Options)(entry.config === undefined ? {} : entry.config)
    const contexts = yield* ContextMessages
    const resolve = yield* makeInstructionResolver(options)
    yield* resolve().pipe(Effect.tapError((error) => Effect.logWarning(error.message)))
    yield* contexts.register({
      name: "workspace-instructions",
      order: 10,
      prepare: ({ history }) =>
        resolve(touchedFiles(history)).pipe(
          Effect.mapError((error) => new SessionError({ message: error.message }))
        ),
      render: (change) => {
        const source = JSON.stringify(change.key)
        if (change.kind === "removed") return `Instructions from ${source} no longer apply.`
        if (change.kind === "updated") return `Replace the previous instructions from ${source}.\n\n${change.text}`
        return change.text
      }
    })
  }).pipe(Plugin.requires([Workspace, ContextMessages]))
