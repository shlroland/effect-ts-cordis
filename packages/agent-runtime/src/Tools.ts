import { Plugin } from "@etsc/core"
import { Effect, Schema, type Scope } from "effect"
import type { StandardJSONSchemaV1, StandardSchemaV1 } from "effect/StandardSchema"

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.JsonObject
}

type Handler<A> = (input: A) => Effect.Effect<Schema.Json, ToolError>

export interface Tool<A> {
  readonly name: string
  readonly description: string
  readonly inputSchema: StandardSchemaV1<unknown, A>
  /** Model-facing description for validators without Standard JSON Schema support. */
  readonly jsonSchema?: Schema.JsonObject
  readonly run: Handler<NoInfer<A>>
}

export class ToolError extends Schema.TaggedError<ToolError>()("ToolError", {
  message: Schema.String
}) {}

function prepareTool<A>(tool: Tool<A>) {
  const { description, name } = tool
  const invalid = (reason: unknown) => new ToolError({ message: `Invalid input for ${name}: ${String(reason)}` })
  const standard: StandardSchemaV1.Props<unknown, A> & Partial<Pick<StandardJSONSchemaV1.Props, "jsonSchema">> =
    tool.inputSchema["~standard"]
  if (standard?.version !== 1 || typeof standard.validate !== "function") {
    throw new TypeError("inputSchema must implement Standard Schema V1")
  }
  const inputSchema = Schema.decodeUnknownSync(Schema.JsonObject)(
    tool.jsonSchema ?? standard.jsonSchema?.input({ target: "draft-2020-12" }) ?? {}
  )
  const run = Effect.fnUntraced(function*(input: unknown) {
    const result = yield* Effect.tryPromise({ try: async () => standard.validate(input), catch: invalid })
    if (result.issues) {
      return yield* invalid(result.issues.map((issue) => issue.message).join(", "))
    }
    return yield* tool.run(result.value)
  })
  return { name, description, inputSchema, run }
}

type Registration = Effect.Effect<void, ToolError, Scope.Scope>

interface ToolSnapshot {
  readonly definitions: ReadonlyArray<ToolDefinition>
  readonly execute: (name: string, input: Schema.Json) => Effect.Effect<Schema.Json, ToolError>
}

export const Tools = Plugin.service<{
  readonly register: <A>(tool: Tool<A>) => Registration
  readonly list: Effect.Effect<ReadonlyArray<ToolDefinition>>
  readonly execute: (name: string, input: Schema.Json) => Effect.Effect<Schema.Json, ToolError>
  readonly snapshot: Effect.Effect<ToolSnapshot>
}>("@etsc/agent-runtime/Tools")

function describeTools(entries: Iterable<ToolDefinition>): ReadonlyArray<ToolDefinition> {
  return Array.from(entries, ({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema: structuredClone(inputSchema)
  }))
}

function retainCurrentTools<Entry>(offered: ReadonlyMap<string, Entry>, current: ReadonlyMap<string, Entry>) {
  const visible = new Map<string, Entry>()
  for (const [name, entry] of offered) {
    if (current.get(name) === entry) visible.set(name, entry)
  }
  return visible
}

function insertTool<Entry extends ToolDefinition>(entries: Map<string, Entry>, entry: Entry) {
  const { name } = entry
  if (name === "run_code") throw new ToolError({ message: `Tool name is reserved: ${name}` })
  if (entries.has(name)) throw new ToolError({ message: `Tool already registered: ${name}` })
  entries.set(name, entry)
  return () => {
    if (entries.get(name) === entry) entries.delete(name)
  }
}

interface ToolRestriction {
  readonly allow?: ReadonlyArray<string>
  readonly deny?: ReadonlyArray<string>
}

interface ToolRegistryOptions<Entry extends ToolDefinition> {
  readonly adapt: (tool: ReturnType<typeof prepareTool>) => Entry
  readonly execute: (
    entry: Entry,
    input: Schema.Json,
    currentStepTools?: () => ReadonlyMap<string, Entry>
  ) => Effect.Effect<Schema.Json, ToolError>
  readonly onChange?: () => void
  readonly scopeChainOf?: (scope: object | undefined) => ReadonlyArray<object>
}

export function makeTools<Entry extends ToolDefinition>({
  adapt,
  execute,
  onChange,
  scopeChainOf = () => []
}: ToolRegistryOptions<Entry>) {
  const global = new Map<string, Entry>()
  const scoped = new WeakMap<object, Map<string, Entry>>()
  const restrictions = new WeakMap<object, Set<(name: string) => boolean>>()

  function insert(registration: Entry, scope?: object) {
    if (scope === undefined) return insertTool(global, registration)
    const layer = scoped.get(scope) ?? new Map<string, Entry>()
    const remove = insertTool(layer, registration)
    scoped.set(scope, layer)
    return () => {
      remove()
      if (layer.size === 0) scoped.delete(scope)
    }
  }

  function inheritedTools(chain: ReadonlyArray<object>, scope?: object) {
    const inherited = new Map(global)
    for (const key of [...chain].reverse()) {
      if (key === scope) continue
      for (const [name, tool] of scoped.get(key) ?? []) inherited.set(name, tool)
    }
    return inherited
  }

  function view(scope?: object) {
    const chain = scopeChainOf(scope)
    const visible = inheritedTools(chain, scope)
    const knownNames = new Set(visible.keys())
    for (const key of chain) {
      for (const admits of restrictions.get(key) ?? []) {
        for (const name of visible.keys()) {
          if (!admits(name)) visible.delete(name)
        }
      }
    }
    for (const [name, tool] of scope === undefined ? [] : scoped.get(scope) ?? []) {
      knownNames.add(name)
      visible.set(name, tool)
    }
    return { visible, knownNames }
  }

  function restrict(scope: object, { allow, deny }: ToolRestriction) {
    if (allow === undefined && deny === undefined) throw new Error("tools.restrict() requires allow or deny")
    const inherited = inheritedTools(scopeChainOf(scope), scope)
    for (const name of [...allow ?? [], ...deny ?? []]) {
      if (!inherited.has(name)) throw new Error(`tools.restrict() names an unknown inherited tool: ${name}`)
    }
    const allowed = allow === undefined ? undefined : new Set(allow)
    const denied = new Set(deny)
    const admits = (name: string) => (allowed === undefined || allowed.has(name)) && !denied.has(name)
    const layer = restrictions.get(scope) ?? new Set()
    layer.add(admits)
    restrictions.set(scope, layer)
    return () => {
      layer.delete(admits)
      if (layer.size === 0) restrictions.delete(scope)
    }
  }

  async function resolve(
    scope: object,
    signal: AbortSignal,
    condition: (entry: Entry) => Promise<boolean> | undefined
  ) {
    const admitted = new Map<string, Entry>()
    signal.throwIfAborted()
    for (const [name, entry] of view(scope).visible) {
      const decision = condition(entry)
      const enabled = decision === undefined || await decision
      signal.throwIfAborted()
      if (enabled) admitted.set(name, entry)
    }
    return {
      dispose: () => admitted.clear(),
      view(requestedScope: object | undefined) {
        if (requestedScope !== scope || admitted.size === 0) return new Map<string, Entry>()
        return retainCurrentTools(admitted, view(scope).visible)
      }
    }
  }

  const service: typeof Tools.Service = {
    register: <A>(tool: Tool<A>) =>
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            const remove = insert(adapt(prepareTool(tool)))
            try {
              onChange?.()
            } catch (cause) {
              remove()
              throw cause
            }
            return remove
          },
          catch: (cause) =>
            cause instanceof ToolError
              ? cause
              : new ToolError({ message: `Invalid schema for ${tool.name}: ${String(cause)}` })
        }),
        (remove) =>
          Effect.sync(() => {
            remove()
            onChange?.()
          })
      ).pipe(Effect.asVoid),
    list: Effect.sync(() => describeTools(global.values())),
    execute: Effect.fnUntraced(function*(name, input) {
      const tool = global.get(name)
      if (tool === undefined) return yield* new ToolError({ message: `Unknown tool: ${name}` })
      return yield* execute(tool, input)
    }),
    snapshot: Effect.sync(() => {
      const offered = new Map(global)
      const currentStepTools = () => retainCurrentTools(offered, global)
      return {
        definitions: describeTools(offered.values()),
        execute: Effect.fnUntraced(function*(name, input) {
          const tool = offered.get(name)
          if (tool === undefined) return yield* new ToolError({ message: `Tool was not offered to the model: ${name}` })
          if (global.get(name) !== tool) {
            return yield* new ToolError({ message: `Tool is no longer available for this step: ${name}` })
          }
          return yield* execute(tool, input, currentStepTools)
        })
      }
    })
  }
  return { service, insert, restrict, view, resolve }
}

const nativeTools = Plugin.effect(Tools, function*() {
  return makeTools({ adapt: (tool) => tool, execute: (tool, input) => tool.run(input) }).service
})

export const toolsPlugin = () => nativeTools
