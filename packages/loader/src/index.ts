export { ExpressionError, isJsExpr, type JsExpr, type ProfileContext, resolveDshHome } from "./Expression.ts"
export { layer } from "./Live.ts"
export {
  type ActivationFailure,
  type LoadedProfile,
  loadProfile,
  type MountSlot,
  PluginActivationTimeout,
  type PluginFactory,
  reloadProfile,
  type ResolvedEntry,
  type UnknownPlugin,
  watchProfile
} from "./Load.ts"
export { ManifestError, type ProfileLayers, readProfileLayers, type SkippedBundle } from "./Manifest.ts"
export {
  bunLayer as bunModuleCacheLayer,
  detectRuntime,
  layer as moduleCacheLayer,
  ModuleCache,
  ModuleCacheRuntimeMismatch,
  ModuleLoadError,
  nodeLayer as nodeModuleCacheLayer,
  type RuntimeKind
} from "./ModuleCache.ts"
export {
  applyPatches,
  decodeEntries,
  decodePatches,
  type Entry,
  InvalidPatch,
  type Patch,
  PatchFileError,
  type PatchResult,
  type PatchWarning,
  readEntryFile,
  readPatchFile
} from "./Patch.ts"
export { loadPlugin, PluginModuleError } from "./PluginModule.ts"
export { PackageResolveError, resolveBundleDir, resolvePackageDirs } from "./Resolve.ts"
export { readTomlProfile, TomlProfileError } from "./TomlProfile.ts"
