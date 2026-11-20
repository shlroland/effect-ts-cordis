export { effect, gen, merge, mergeAll, Plugin, provide, requires, service } from "./internal/core.ts"
export { CircularDependency, DuplicateProvide, makeGraph, type PluginGraph, type PluginNode } from "./internal/graph.ts"
export {
  type CoverFn,
  type CoverMismatch,
  type IdentifiersOf,
  type IdentifiersOfInput,
  InvalidRequirement,
  isPluginService,
  type PluginService,
  PluginServiceBrand,
  type Uncovered
} from "./internal/service.ts"
