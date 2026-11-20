export { effect, gen, merge, mergeAll, Plugin, provide, service } from "./internal/core.ts"
export {
  CircularDependency,
  describe,
  DuplicateProvide,
  InvalidPluginProbeYield,
  isGenerator,
  isPluginService,
  makeGraph,
  type PluginGraph,
  type PluginNode,
  type PluginService,
  PluginServiceBrand,
  stubFor
} from "./internal/kit.ts"
