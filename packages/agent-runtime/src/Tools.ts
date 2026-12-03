import { Plugin } from "@etsc/core"
import { Effect, Schema, type Scope } from "effect"
import type { StandardJSONSchemaV1, StandardSchemaV1 } from "effect/StandardSchema"

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.JsonObject
}

type Handler<A> = (input: A) => Effect.Effect<Schema.Json, ToolError>

export interface CordisToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Schema.JsonObject
  readonly output: {
    readonly schema: Schema.JsonObject
    readonly render: (args: unknown, value: Schema.Json) => ReadonlyArray<unknown>
    readonly presentationMeta?: (args: unknown, value: Schema.Json) => Schema.Json
  }
  readonly execute: (input: unknown, context: { readonly signal: AbortSignal }) => Promise<unknown>
  readonly deferLoading?: boolean
  readonly timeoutMs?: number
}

export interface ToolRegistration {
  readonly definition: CordisToolDefinition
  readonly when?: (context: unknown) => boolean | Promise<boolean>
  readonly run?: Handler<Schema.Json>
}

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
  const definition: CordisToolDefinition = {
    name,
    description,
    parameters: inputSchema,
    output: { schema: {}, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
    execute: (input, { signal }) => Effect.runPromise(run(input), { signal })
  }
  return { definition, run }
}

type Registration = Effect.Effect<void, ToolError, Scope.Scope>

interface ToolRestriction {
  readonly allow?: ReadonlyArray<string>
  readonly deny?: ReadonlyArray<string>
}

export const Tools = Plugin.service<{
  readonly register: <A>(tool: Tool<A>) => Registration
  readonly list: Effect.Effect<ReadonlyArray<ToolDefinition>>
  readonly execute: (name: string, input: Schema.Json) => Effect.Effect<Schema.Json, ToolError>
}>("@etsc/agent-runtime/Tools")

interface CordisDispatch {
  readonly onChange: () => void
  readonly scopeChainOf: (scope: object | undefined) => ReadonlyArray<object>
  readonly execute: (name: string, input: Schema.Json, signal: AbortSignal) => Promise<unknown>
}

function makeTools() {
  let dispatch: CordisDispatch | undefined
  const global = new Map<string, ToolRegistration>()
  const scoped = new WeakMap<object, Map<string, ToolRegistration>>()
  const restrictions = new WeakMap<object, Set<(name: string) => boolean>>()

  function insert(registration: ToolRegistration, scope?: object) {
    const { name } = registration.definition
    if (name === "run_code") throw new ToolError({ message: `Tool name is reserved: ${name}` })
    let layer = scope === undefined ? global : scoped.get(scope)
    if (layer === undefined && scope !== undefined) {
      layer = new Map()
      scoped.set(scope, layer)
    }
    if (layer === undefined || layer.has(name)) throw new ToolError({ message: `Tool already registered: ${name}` })
    const owner = layer
    owner.set(name, registration)
    return () => {
      if (owner.get(name) !== registration) return
      owner.delete(name)
      if (scope !== undefined && owner.size === 0) scoped.delete(scope)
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
    const chain = dispatch?.scopeChainOf(scope) ?? []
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
    const inherited = inheritedTools(dispatch?.scopeChainOf(scope) ?? [], scope)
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

  const service: typeof Tools.Service = {
    register: <A>(tool: Tool<A>) =>
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            const remove = insert(prepareTool(tool))
            try {
              dispatch?.onChange()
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
            dispatch?.onChange()
          })
      ).pipe(Effect.asVoid),
    list: Effect.sync(() =>
      Array.from(global.values(), ({ definition: { name, description, parameters } }) => ({
        name,
        description,
        inputSchema: structuredClone(parameters)
      }))
    ),
    execute: Effect.fnUntraced(function*(name, input) {
      const tool = global.get(name)
      if (tool === undefined || tool.when !== undefined) {
        return yield* new ToolError({ message: `Unknown tool: ${name}` })
      }
      const current = dispatch
      if (current === undefined) {
        if (tool.run === undefined) return yield* new ToolError({ message: `No tool executor for ${name}` })
        return yield* tool.run(input)
      }
      return yield* Effect.tryPromise({
        try: (signal) => current.execute(name, input, signal),
        catch: (cause) => cause instanceof ToolError ? cause : new ToolError({ message: String(cause) })
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
        Effect.mapError((cause) => cause instanceof ToolError ? cause : new ToolError({ message: cause.message }))
      )
    })
  }
  function attach(cordisDispatch: CordisDispatch) {
    if (dispatch !== undefined) throw new Error("The Tools service already has a Cordis adapter")
    dispatch = cordisDispatch
    return () => {
      dispatch = undefined
    }
  }
  return { service, insert, restrict, view, attach }
}

const registries = new WeakMap<object, ReturnType<typeof makeTools>>()

export function registryFor(service: unknown) {
  const registry = typeof service === "object" && service !== null ? registries.get(service) : undefined
  if (registry === undefined) throw new Error("The Cordis tools adapter requires @etsc/agent-runtime/Tools")
  return registry
}

export const toolsPlugin = Plugin.effect(Tools, function*() {
  const registry = makeTools()
  registries.set(registry.service, registry)
  return registry.service
})
