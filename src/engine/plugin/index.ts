export { effect, gen, merge, mergeAll, Plugin, provide, service } from "./internal/core.ts"
export {
  CircularDependency,
  type CoverFn,
  type CoverMismatch,
  DuplicateProvide,
  type IdentifiersOf,
  InvalidRequirement,
  isPluginService,
  makeGraph,
  type PluginGraph,
  type PluginNode,
  type PluginService,
  PluginServiceBrand
} from "./internal/kit.ts"
