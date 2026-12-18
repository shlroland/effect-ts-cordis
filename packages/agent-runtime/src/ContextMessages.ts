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

export interface InputContextProvider {
  readonly name: string
  readonly order: number
  readonly onInput: (input: {
    readonly sessionId: string
    readonly text: string
  }) => Effect.Effect<string | undefined, SessionError>
}

type Provider = ContextProvider | InputContextProvider

export const ContextMessages = Plugin.service("@etsc/agent-runtime/ContextMessages")<{
  readonly register: (provider: Provider) => Effect.Effect<void, SessionError, Scope.Scope>
  readonly prepare: (context: PrepareContext) => Effect.Effect<ReadonlyArray<ContextMessage>, SessionError>
}>()

// Keep the original path field so existing workspace snapshots replay without a second baseline.
const isUpdate = Schema.is(Schema.Struct({
  changes: Schema.Array(Schema.Struct({ path: Schema.String, version: Schema.NullOr(Schema.String) }))
}))

function visibleVersions(history: ReadonlyArray<SessionEvent>) {
  const sources = new Map<string, Map<string, string>>()
  for (const event of history) {
    if (event.kind !== "context" || event.delivery === "once" || !isUpdate(event.metadata)) continue
    const versions = sources.get(event.source) ?? new Map<string, string>()
    for (const { path, version } of event.metadata.changes) {
      if (version === null) versions.delete(path)
      else versions.set(path, version)
    }
    sources.set(event.source, versions)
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

    const prepare = Effect.fnUntraced(function*(context: PrepareContext) {
      const ordered = [...providers.values()].sort((a, b) => a.order - b.order)
      if (ordered.length === 0) return []
      const visible = visibleVersions(context.history)
      const messages: Array<ContextMessage> = []
      for (const provider of ordered) {
        if ("onInput" in provider) {
          for (const input of context.inputs ?? []) {
            const text = yield* provider.onInput({ sessionId: context.sessionId, text: input })
            if (text !== undefined) messages.push({ kind: "context", source: provider.name, text, delivery: "once" })
          }
          continue
        }
        const current = yield* provider.prepare(context)
        const previous = visible.get(provider.name)
        const changes: Array<{ path: string; version: string | null }> = []
        const parts: Array<string> = []
        const render = provider.render ?? renderChange
        for (const key of previous?.keys() ?? []) {
          if (current.has(key)) continue
          parts.push(render({ kind: "removed", key }))
          changes.push({ path: key, version: null })
        }
        for (const [key, text] of current) {
          const version = yield* digest.digestHex(Digest.sha256, encoder.encode(text))
          if (previous?.get(key) === version) continue
          parts.push(render({ kind: previous?.has(key) ? "updated" : "added", key, text }))
          changes.push({ path: key, version })
        }
        if (changes.length === 0) continue
        if (parts.some((part) => !part.trim())) {
          return yield* new SessionError({ message: `Empty context from ${provider.name}` })
        }
        messages.push({ kind: "context", source: provider.name, text: parts.join("\n\n"), metadata: { changes } })
      }
      return messages
    })
    return ContextMessages.of({ register, prepare })
  })
