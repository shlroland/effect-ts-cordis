import { Cordis, Plugin } from "@etsc/core"
import { Effect, Schema, type Scope } from "effect"
import type { StandardJSONSchemaV1, StandardSchemaV1 } from "effect/StandardSchema"
import { randomUUID } from "node:crypto"

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.JsonObject
}

type Handler<A> = (input: A) => Effect.Effect<Schema.Json, ToolError>

interface CordisToolDefinition {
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

interface ToolRegistration {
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

function makeTools(dispatch?: CordisDispatch) {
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
      if (dispatch === undefined) {
        if (tool.run === undefined) return yield* new ToolError({ message: `No tool executor for ${name}` })
        return yield* tool.run(input)
      }
      return yield* Effect.tryPromise({
        try: (signal) => dispatch.execute(name, input, signal),
        catch: (cause) => cause instanceof ToolError ? cause : new ToolError({ message: String(cause) })
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
        Effect.mapError((cause) => cause instanceof ToolError ? cause : new ToolError({ message: cause.message }))
      )
    })
  }
  return { service, insert, restrict, view }
}

interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: CordisToolDefinition["parameters"]
  readonly deferLoading?: boolean
}

interface ToolSet {
  view(scope: object | undefined): ReadonlyMap<string, CordisToolDefinition>
}

interface Batch {
  readonly calls: ReadonlyArray<
    { readonly type: "tool-call"; readonly id: string; readonly name: string; readonly arguments: string }
  >
  readonly signal: AbortSignal
  readonly agent?: object
}

interface BatchResult {
  readonly results: ReadonlyArray<{
    readonly result: {
      readonly isError: boolean
      readonly value?: unknown
      readonly error?: { readonly message: string }
    }
  }>
}

interface PromptSection<A> {
  readonly name: string
  readonly order: number
  readonly interpolate?: boolean
  readonly text: string | ((input: A) => string)
}

interface PromptContext {
  readonly scope?: object
  readonly toolSet?: ToolSet
}

interface Executor {
  readonly sections?: ReadonlyArray<PromptSection<ReadonlyArray<CordisToolDefinition>>>
  readonly describe: (tools: ReadonlyArray<CordisToolDefinition>) => {
    readonly schemas: ReadonlyArray<ToolSchema>
    readonly knownNames?: ReadonlyArray<string>
  }
  readonly execute: (batch: Batch) => Promise<BatchResult>
}

interface SystemPrompt {
  tools(provider: (context: PromptContext) => object): () => void
  section(section: PromptSection<PromptContext>): () => void
}

export interface DshToolsOptions {
  readonly scopeOf: (context: Cordis.Context) => object | undefined
  readonly scopeChainOf: (scope: object | undefined) => ReadonlyArray<object>
  readonly assertSupportedJsonSchema: (schema: unknown) => void
}

const nativeTools = Plugin.effect(Tools, function*() {
  return makeTools().service
})

/** With DSH options, publish both tool APIs from the same Cordis mount. */
export function toolsPlugin(): typeof nativeTools
export function toolsPlugin(options: DshToolsOptions): ReturnType<typeof cordisTools>
export function toolsPlugin(options?: DshToolsOptions) {
  return options === undefined ? nativeTools : cordisTools(options)
}

function cordisTools(options: DshToolsOptions) {
  return {
    name: "etsc-tools",
    inject: ["systemPrompt"],
    apply(ctx: Cordis.Context) {
      const systemPrompt = ctx.get("systemPrompt") as SystemPrompt
      const executorScopes = new Map<object | undefined, { executor: Executor | undefined }>()
      const resolveExecutor = (scope?: object) => {
        for (const key of [...options.scopeChainOf(scope), undefined]) {
          const selection = executorScopes.get(key)
          if (selection?.executor !== undefined) return selection.executor
          if (selection !== undefined) break
        }
      }
      const selectExecutor = (scope?: object) => {
        const executor = resolveExecutor(scope)
        if (executor === undefined) throw new Error("The selected tool executor is unavailable")
        return executor
      }
      const onChange = () => ctx.emit("tools/change")
      const registry = makeTools({
        onChange,
        scopeChainOf: options.scopeChainOf,
        async execute(name, input, signal) {
          const { results } = await selectExecutor().execute({
            signal,
            calls: [{ type: "tool-call", id: randomUUID(), name, arguments: JSON.stringify(input) }]
          })
          const first = results[0]?.result
          if (first === undefined || first.isError) {
            throw new ToolError({ message: first?.error?.message ?? `Tool failed: ${name}` })
          }
          return first.value
        }
      })
      const registrations = new Set<() => void>()
      ctx.effect(
        () => () => {
          for (const remove of registrations) remove()
          registrations.clear()
        },
        "tools.cleanup()"
      )

      const guards = new Map<
        object | undefined,
        Set<(execution: { readonly agent?: object }) => string | object | undefined>
      >()
      class CordisTools extends Cordis.Service {
        register(definition: CordisToolDefinition, registration: Pick<ToolRegistration, "when"> = {}) {
          const { output, timeoutMs } = definition
          if (
            typeof output?.render !== "function" ||
            (output.presentationMeta !== undefined && typeof output.presentationMeta !== "function")
          ) {
            throw new TypeError(`tool "${definition.name}" must declare output { schema, render }`)
          }
          options.assertSupportedJsonSchema(output.schema)
          if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
            throw new TypeError(`tool "${definition.name}" timeoutMs must be a positive finite number`)
          }
          const scope = options.scopeOf(this.ctx)
          return this.ctx.effect(function*() {
            const remove = registry.insert({
              definition,
              ...(registration.when === undefined ? {} : { when: registration.when })
            }, scope)
            registrations.add(remove)
            yield () => {
              if (registrations.delete(remove)) {
                remove()
                onChange()
              }
            }
            onChange()
          }, "tools.register()")
        }

        restrict(filter: Parameters<typeof registry.restrict>[1]) {
          const scope = options.scopeOf(this.ctx)
          if (scope === undefined) throw new Error("tools.restrict() requires a scoped context")
          return this.ctx.effect(function*() {
            const remove = registry.restrict(scope, filter)
            yield () => {
              remove()
              onChange()
            }
            onChange()
          }, "tools.restrict()")
        }

        get(name: string, scope?: object, toolSet?: ToolSet) {
          return toolSet === undefined
            ? registry.view(scope).visible.get(name)?.definition
            : toolSet.view(scope).get(name)
        }

        executable(name: string, scope?: object, toolSet?: ToolSet) {
          if (toolSet !== undefined) return toolSet.view(scope).get(name)
          const entry = registry.view(scope).visible.get(name)
          return entry?.when === undefined ? entry?.definition : undefined
        }

        definitions(scope?: object, toolSet?: ToolSet) {
          if (toolSet !== undefined) return [...toolSet.view(scope).values()]
          return Array.from(registry.view(scope).visible.values(), ({ definition }) => definition)
        }

        schemas(scope?: object, toolSet?: ToolSet): ReadonlyArray<ToolSchema> {
          return this.definitions(scope, toolSet).map(({ deferLoading, description, name, parameters }) => ({
            name,
            description,
            parameters: structuredClone(parameters),
            ...(deferLoading === true ? { deferLoading } : {})
          }))
        }

        async resolve(context: { readonly agent: object; readonly signal: AbortSignal }) {
          const { agent, signal } = context
          const admitted = new Map<string, ToolRegistration>()
          signal.throwIfAborted()
          for (const [name, entry] of registry.view(agent).visible) {
            const enabled = entry.when === undefined || await entry.when(context)
            signal.throwIfAborted()
            if (enabled) admitted.set(name, entry)
          }
          let closed = false
          return {
            dispose: () => {
              closed = true
            },
            view(scope: object | undefined) {
              const visible = new Map<string, CordisToolDefinition>()
              if (closed || scope !== agent) return visible
              const current = registry.view(agent).visible
              for (const [name, entry] of admitted) {
                if (current.get(name) === entry) visible.set(name, entry.definition)
              }
              return visible
            }
          }
        }

        setExecutor(executor: Executor) {
          const caller = this.ctx
          const scope = options.scopeOf(caller)
          if (executorScopes.get(scope)?.executor !== undefined) {
            throw new Error("Only one tool executor may be registered in each scope")
          }
          const selection: { executor: Executor | undefined } = { executor }
          const describe = (scope?: object, toolSet?: ToolSet) => this.definitions(scope, toolSet)
          return caller.effect(function*() {
            if (executor.sections?.length) {
              const prompt = caller.get("systemPrompt") as SystemPrompt
              for (const section of executor.sections) {
                yield prompt.section({
                  ...section,
                  text: ({ scope, toolSet }) => {
                    if (resolveExecutor(scope) !== executor) return ""
                    return typeof section.text === "function" ? section.text(describe(scope, toolSet)) : section.text
                  }
                })
              }
            }
            executorScopes.set(scope, selection)
            yield () => {
              selection.executor = undefined
            }
          }, "tools.setExecutor()")
        }

        async execute(batch: Batch) {
          return selectExecutor(batch.agent).execute(batch)
        }

        guard(guard: (execution: { readonly agent?: object }) => string | object | undefined) {
          const scope = options.scopeOf(this.ctx)
          return this.ctx.effect(() => {
            const registration = (execution: { readonly agent?: object }) => guard(execution)
            const layer = guards.get(scope) ?? new Set()
            layer.add(registration)
            guards.set(scope, layer)
            return () => {
              layer.delete(registration)
              if (layer.size === 0) guards.delete(scope)
            }
          }, "tools.guard()")
        }

        checkGuards(execution: { readonly agent?: object }) {
          for (const scope of [undefined, ...[...options.scopeChainOf(execution.agent)].reverse()]) {
            for (const guard of guards.get(scope) ?? []) {
              const denial = guard(execution)
              if (denial !== undefined) return typeof denial === "string" ? { reason: denial } : denial
            }
          }
        }
      }
      ctx.provide(Tools.key, registry.service)
      const tools = new CordisTools(ctx, "tools")
      systemPrompt.tools(({ scope, toolSet }) => {
        const description = selectExecutor(scope).describe(tools.definitions(scope, toolSet))
        return { ...description, knownNames: description.knownNames ?? [...registry.view(scope).knownNames] }
      })
    }
  }
}
