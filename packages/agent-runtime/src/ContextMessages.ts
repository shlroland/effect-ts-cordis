import { Plugin } from "@etsc/core"
import { Effect, Schema, type Scope } from "effect"
import { Digest } from "effect/crypto"
import type { PrepareBudget } from "./ContextBudgets.ts"
import { type ContextMessage, SessionError, type SessionEvent } from "./Session.ts"

export interface PrepareContext {
  readonly sessionId: string
  readonly history: ReadonlyArray<SessionEvent>
  readonly budget?: PrepareBudget
  /** Newly admitted inputs only. Absent on request refresh and history replay. */
  readonly inputs?: ReadonlyArray<string>
}

export type ContextChange =
  | { readonly kind: "added" | "updated"; readonly key: string; readonly text: string }
  | { readonly kind: "removed"; readonly key: string }

export interface ContextProvider {
  readonly name: string
  readonly order: number
  /** Return all currently applicable entries, keyed by a stable name within this provider. */
  readonly prepare: (context: PrepareContext) => Effect.Effect<ReadonlyMap<string, string>, SessionError>
  readonly render?: (change: ContextChange) => string
}

export interface ContextEntry {
  readonly version: string
  readonly text?: string
}

export interface ContextProviderState {
  readonly entries: ReadonlyMap<string, ContextEntry>
  readonly messages: ReadonlyArray<ContextMessage>
  readonly versionOf: (text: string) => Effect.Effect<string>
}

export interface ContextPlan {
  /** Keys that remain applicable, including entries whose updates are deferred. */
  readonly eligible: ReadonlySet<string>
  readonly entries: ReadonlyMap<string, string>
  readonly notice?: string
}

export interface PlannedContextProvider {
  readonly name: string
  readonly order: number
  readonly plan: (context: PrepareContext, previous: ContextProviderState) => Effect.Effect<ContextPlan, SessionError>
  readonly render?: (change: ContextChange) => string
}

export interface ContextPreparation {
  readonly messages: ReadonlyArray<ContextMessage>
  readonly required: ReadonlyArray<ContextMessage>
}

export interface InputContextProvider {
  readonly name: string
  readonly order: number
  readonly onInput: (input: {
    readonly sessionId: string
    readonly text: string
  }) => Effect.Effect<string | undefined, SessionError>
}

type Provider = ContextProvider | PlannedContextProvider | InputContextProvider

export const ContextMessages = Plugin.service("@etsc/agent-runtime/ContextMessages")<{
  readonly register: (provider: Provider) => Effect.Effect<void, SessionError, Scope.Scope>
  readonly prepare: (context: PrepareContext) => Effect.Effect<ReadonlyArray<ContextMessage>, SessionError>
  readonly preparePlan?: (context: PrepareContext) => Effect.Effect<ContextPreparation, SessionError>
}>()

// Keep the original path field so existing workspace snapshots replay without a second baseline.
const isUpdate = Schema.is(Schema.Struct({
  changes: Schema.Array(Schema.Struct({
    path: Schema.String,
    version: Schema.NullOr(Schema.String),
    text: Schema.optionalKey(Schema.String)
  }))
}))

function visibleContexts(history: ReadonlyArray<SessionEvent>) {
  const sources = new Map<string, { entries: Map<string, ContextEntry>; messages: Array<ContextMessage> }>()
  for (const event of history) {
    const messages = event.kind === "context-batch" ? event.messages : event.kind === "context" ? [event] : []
    for (const message of messages) {
      if (message.delivery === "once") continue
      const state: { entries: Map<string, ContextEntry>; messages: Array<ContextMessage> } =
        sources.get(message.source) ?? { entries: new Map(), messages: [] }
      state.messages.push(message)
      if (isUpdate(message.metadata)) {
        for (const { path, version, text } of message.metadata.changes) {
          if (version === null) state.entries.delete(path)
          else state.entries.set(path, { version, ...(text === undefined ? {} : { text }) })
        }
      }
      sources.set(message.source, state)
    }
  }
  return sources
}

function renderChange(change: ContextChange) {
  const key = JSON.stringify(change.key)
  if (change.kind === "removed") return `Context for ${key} no longer applies.`
  if (change.kind === "updated") return `Replace the previous context for ${key}.\n\n${change.text}`
  return change.text
}

export const contextMessagesPlugin = () =>
  Plugin.effect(ContextMessages, function*() {
    const digest = yield* Effect.provide(Digest.Digest, Digest.layerWebCrypto)
    const encoder = new TextEncoder()
    const providers = new Map<string, Provider>()

    const register = (provider: Provider) =>
      Effect.acquireRelease(
        Effect.gen(function*() {
          const { name, order } = provider
          if (!name || !Number.isFinite(order)) return yield* new SessionError({ message: "Invalid context provider" })
          if (providers.has(name)) return yield* new SessionError({ message: `Duplicate context provider: ${name}` })
          providers.set(name, { ...provider })
          return name
        }),
        (name) => Effect.sync(() => providers.delete(name))
      ).pipe(Effect.asVoid)

    const versionOf = (text: string) => digest.digestHex(Digest.sha256, encoder.encode(text))
    const preparePlan = Effect.fnUntraced(
      function*(context: PrepareContext): Effect.fn.Return<ContextPreparation, SessionError> {
        const ordered = [...providers.values()].sort((a, b) => a.order - b.order)
        const visible = visibleContexts(context.history)
        const messages: Array<ContextMessage> = []
        const required: Array<ContextMessage> = []
        for (const provider of ordered) {
          if ("onInput" in provider) {
            for (const input of context.inputs ?? []) {
              const text = yield* provider.onInput({ sessionId: context.sessionId, text: input })
              if (text !== undefined) {
                const message = { kind: "context", source: provider.name, text, delivery: "once" } as const
                messages.push(message)
                required.push(message)
              }
            }
            continue
          }
          const previous = visible.get(provider.name) ?? { entries: new Map(), messages: [] }
          const plan = "plan" in provider
            ? yield* provider.plan(context, { ...previous, versionOf })
            : { entries: yield* provider.prepare(context) }
          const planned = "eligible" in plan
          const eligible = planned ? plan.eligible : plan.entries
          const removed: Array<{ path: string; version: null }> = []
          const changes: Array<{ path: string; version: string; text?: string }> = []
          const removals: Array<string> = []
          const updates: Array<string> = []
          const render = provider.render ?? renderChange
          for (const key of previous.entries.keys()) {
            if (eligible.has(key)) continue
            removals.push(render({ kind: "removed", key }))
            removed.push({ path: key, version: null })
          }
          for (const [key, text] of plan.entries) {
            if (!eligible.has(key)) {
              return yield* new SessionError({ message: `Ineligible context entry from ${provider.name}` })
            }
            const version = yield* versionOf(text)
            if (previous.entries.get(key)?.version === version) continue
            updates.push(render({ kind: previous.entries.has(key) ? "updated" : "added", key, text }))
            changes.push({ path: key, version, ...(planned ? { text } : {}) })
          }
          if (planned && plan.notice !== undefined) updates.push(plan.notice)
          if ([...removals, ...updates].some((part) => !part.trim())) {
            return yield* new SessionError({ message: `Empty context from ${provider.name}` })
          }
          if (planned) {
            if (removals.length > 0) {
              const message = {
                kind: "context",
                source: provider.name,
                text: removals.join("\n\n"),
                metadata: { changes: removed }
              } as const
              messages.push(message)
              required.push(message)
            }
            if (updates.length > 0) {
              messages.push({
                kind: "context",
                source: provider.name,
                text: updates.join("\n\n"),
                metadata: { changes }
              })
            }
          } else if (removals.length > 0 || updates.length > 0) {
            const message = {
              kind: "context",
              source: provider.name,
              text: [...removals, ...updates].join("\n\n"),
              metadata: { changes: [...removed, ...changes] }
            } as const
            messages.push(message)
            required.push(message)
          }
        }
        return { messages, required }
      }
    )
    return ContextMessages.of({
      register,
      preparePlan,
      prepare: (context) => preparePlan(context).pipe(Effect.map(({ messages }) => messages))
    })
  })
