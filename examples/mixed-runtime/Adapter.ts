import { scopeChainOf, scopeOf } from "@deepseek-ai/dsh-scope"
import { assertSupportedJsonSchema } from "@deepseek-ai/dsh-tools"
import { dshToolsPlugin } from "@etsc/agent-runtime"

export const { apply, inject, name } = dshToolsPlugin({
  scopeOf: (context) => Reflect.apply(scopeOf, undefined, [context]),
  scopeChainOf,
  assertSupportedJsonSchema
})
