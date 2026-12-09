import { scopeChainOf, scopeOf } from "@deepseek-ai/dsh-scope"
import { assertSupportedJsonSchema } from "@deepseek-ai/dsh-tools"
import { executeToolBatch, ToolExecutionPipeline } from "@deepseek-ai/dsh-tools/pipeline"
import { toolsPlugin } from "@etsc/agent-runtime"

export const { apply, inject, name } = toolsPlugin({
  scopeOf: (context) => Reflect.apply(scopeOf, undefined, [context]),
  scopeChainOf,
  assertSupportedJsonSchema,
  runBatch: (context, batch, get) =>
    Reflect.apply(executeToolBatch, undefined, [batch, Reflect.construct(ToolExecutionPipeline, [context, { get }])])
})
