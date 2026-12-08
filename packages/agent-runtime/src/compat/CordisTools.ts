import { Cordis } from "@etsc/core"
import * as Uuid from "@etsc/shared/Uuid"
import { Effect, Schema } from "effect"
import { dispatchTool, makeTools, type ToolDefinition, ToolError, Tools } from "../Tools.ts"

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

interface ToolRegistration extends ToolDefinition {
  readonly definition: CordisToolDefinition
  readonly when?: (context: unknown) => boolean | Promise<boolean>
  readonly parallelSafe?: boolean
  readonly nativeRun?: (input: unknown, check: Effect.Effect<void, ToolError>) => Effect.Effect<Schema.Json, ToolError>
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
  readonly toolSet?: ToolSet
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

export function cordisTools(options: DshToolsOptions) {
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
      const registry = makeTools<ToolRegistration>({
        onChange,
        scopeChainOf: options.scopeChainOf,
        adapt: ({ name, description, inputSchema, parallelSafe, run }) => ({
          name,
          description,
          inputSchema,
          parallelSafe,
          nativeRun: (input, check) => run(input, { check, started: Effect.void }),
          definition: {
            name,
            description,
            parameters: inputSchema,
            output: { schema: {}, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
            execute: (input, { signal }) => Effect.runPromise(run(input), { signal })
          }
        }),
        execute: (tool, input, execution, currentStepTools) => {
          const { name, when } = tool
          if (when !== undefined) return Effect.fail(new ToolError({ message: `Unknown tool: ${name}` }))
          const toolSet: ToolSet | undefined = currentStepTools === undefined ? undefined : {
            view(scope) {
              const visible = new Map<string, CordisToolDefinition>()
              if (scope !== undefined) return visible
              for (const [name, entry] of currentStepTools()) {
                if (entry.when !== undefined) continue
                const { definition, nativeRun } = entry
                visible.set(
                  name,
                  entry === tool && nativeRun !== undefined
                    ? {
                      ...definition,
                      execute: (input, { signal }) => Effect.runPromise(nativeRun(input, execution.check), { signal })
                    }
                    : definition
                )
              }
              return visible
            }
          }
          return Effect.flatMap(Uuid.v4, (id) =>
            dispatchTool(
              execution,
              Effect.tryPromise({
                try: async (signal) => {
                  const { results } = await selectExecutor().execute({
                    signal,
                    calls: [{ type: "tool-call", id, name, arguments: JSON.stringify(input) }],
                    ...(toolSet === undefined ? {} : { toolSet })
                  })
                  const first = results[0]?.result
                  if (first === undefined || first.isError) {
                    throw new ToolError({ message: first?.error?.message ?? `Tool failed: ${name}` })
                  }
                  return first.value
                },
                catch: (cause) => cause instanceof ToolError ? cause : new ToolError({ message: String(cause) })
              }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
                Effect.mapError((cause) =>
                  cause instanceof ToolError ? cause : new ToolError({ message: cause.message })
                )
              )
            ))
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
              name: definition.name,
              description: definition.description,
              get inputSchema() {
                return definition.parameters
              },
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
          const resolved = await registry.resolve(
            agent,
            signal,
            (entry) => entry.when === undefined ? undefined : Promise.resolve(entry.when(context))
          )
          return {
            dispose: resolved.dispose,
            view(scope: object | undefined) {
              return new Map(Array.from(resolved.view(scope), ([name, entry]) => [name, entry.definition]))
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
