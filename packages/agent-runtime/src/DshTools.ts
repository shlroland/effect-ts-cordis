import { Cordis } from "@etsc/core"
import { randomUUID } from "node:crypto"
import { type CordisToolDefinition, registryFor, ToolError, type ToolRegistration, Tools } from "./Tools.ts"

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

/** Mount in place of the DSH ToolsService alongside the Effect runtime and DSH executor. */
export function dshToolsPlugin(options: DshToolsOptions) {
  return {
    name: "etsc-dsh-tools",
    inject: ["systemPrompt", Tools.key],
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
      const registry = registryFor(ctx.get(Tools.key))
      const registrations = new Set<() => void>()
      ctx.effect(() => {
        const detach = registry.attach({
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
        return () => {
          for (const remove of registrations) remove()
          registrations.clear()
          detach()
        }
      }, "tools.attach()")

      const guards = new Map<
        object | undefined,
        Set<(execution: { readonly agent?: object }) => string | object | undefined>
      >()
      class DshTools extends Cordis.Service {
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
      const tools = new DshTools(ctx, "tools")
      systemPrompt.tools(({ scope, toolSet }) => {
        const description = selectExecutor(scope).describe(tools.definitions(scope, toolSet))
        return { ...description, knownNames: description.knownNames ?? [...registry.view(scope).knownNames] }
      })
    }
  }
}
