import { dirname } from "node:path"
import * as ts from "typescript"

const auto = "@etsc/bun-plugin/auto"
const core = "@etsc/core"

const compilerOptions = (config: string | undefined) => {
  const defaults: ts.CompilerOptions = {
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
    strict: true,
    allowImportingTsExtensions: true,
    noEmit: true
  }
  if (!config) return defaults
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys,
    // Bun chooses entry points. Only follow their imports instead of loading
    // every test, example and sibling package included by a monorepo config.
    readDirectory: () => [],
    onUnRecoverableConfigFileDiagnostic(error) {
      throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"))
    }
  })
  if (!parsed) throw new Error(`Cannot read ${config}`)
  return parsed.options
}

const fail = (node: ts.Node, reason: string): never => {
  const source = node.getSourceFile()
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart())
  throw new Error(`@etsc/bun-plugin: ${source.fileName}:${line + 1}:${character + 1}: ${reason}`)
}

const inferredKeys = (checker: ts.TypeChecker, call: ts.CallExpression, binding: ts.Symbol) => {
  const graph = checker.getTypeAtLocation(call)
  const field = (name: string) => {
    const prop = graph.getProperty(name)
    const type = prop && checker.getTypeOfSymbolAtLocation(prop, call).getCallSignatures()[0]?.getReturnType()
    return type ?? fail(call, "Cannot resolve PluginGraph. Check imports and TypeScript diagnostics.")
  }

  // Match the unique-symbol property, including through aliases of PluginId.
  const namespace = checker.getAliasedSymbol(binding)
  const id = checker.getExportsOfModule(namespace).find((s) => s.name === "PluginId")
  const brand = id && checker.getDeclaredTypeOfSymbol(id).getProperties()[0]
  if (!brand) return fail(call, "Cannot resolve the PluginId brand.")

  const keys = (type: ts.Type) => {
    const found = new Set<string>()
    for (const part of type.isUnion() ? type.types : [type]) {
      if (
        part.flags &
        (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive | ts.TypeFlags.TypeParameter |
          ts.TypeFlags.Conditional)
      ) {
        return fail(call, "Cannot infer requirements from " + checker.typeToString(part))
      }
      const property = part.getProperties().find((p) => p.escapedName === brand.escapedName)
      if (!property) continue
      const key = checker.getTypeOfSymbolAtLocation(property, call).getCallSignatures()[0]?.getReturnType()
      if (!key?.isStringLiteral()) return fail(call, "Each PluginId must have a single literal service key.")
      found.add(key.value)
    }
    return found
  }

  const needs = keys(field("_R"))
  for (const key of keys(field("_Provides"))) {
    if (needs.has(key)) return fail(call, `Plugin ${key} cannot wait for itself.`)
  }
  return [...needs].sort()
}

const rewrite = (source: ts.SourceFile, checker: ts.TypeChecker) => {
  const edits: Array<{ at: number; insert: string }> = []
  const inspect = (call: ts.CallExpression) => {
    const access = call.expression
    if (!ts.isPropertyAccessExpression(access) || !ts.isIdentifier(access.expression)) return
    const method = access.name.text
    if (method !== "effect" && method !== "gen") return
    if (call.arguments.length !== (method === "effect" ? 2 : 1) || call.arguments.some(ts.isSpreadElement)) return
    const binding = checker.getSymbolAtLocation(access.expression)
    const spec = binding?.declarations?.[0]
    if (!binding || !spec || !ts.isImportSpecifier(spec) || (spec.propertyName ?? spec.name).text !== "Plugin") return
    const from = spec.parent.parent.parent.moduleSpecifier
    if (!ts.isStringLiteral(from) || (from.text !== core && from.text !== auto)) return
    const keys = inferredKeys(checker, call, binding)
    if (keys.length === 0 && from.text === core) return
    const tags = keys.map((key) => `${access.expression.getText(source)}.service(${JSON.stringify(key)})()`)
    edits.push({ at: call.arguments.at(-1)!.getStart(source), insert: `[${tags.join(", ")}], ` })
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) inspect(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  let text = source.text
  for (const { at, insert } of edits.sort((a, b) => b.at - a.at)) {
    text = text.slice(0, at) + insert + text.slice(at)
  }
  return text
}

export const makeTransform = () => {
  const projects = new Map<string | undefined, { program: ts.Program; loaded: Set<string> }>()
  return (file: string, source: string, reload: boolean) => {
    if ((!source.includes(core) && !source.includes(auto)) || !/\.\s*(?:effect|gen)\b/.test(source)) return source
    const config = ts.findConfigFile(dirname(file), ts.sys.fileExists)
    let project = projects.get(config)
    // The loader can evict a module and import the same URL after just a
    // helper changed. Re-read the type graph even if this file is identical.
    if (reload || !project || project.loaded.has(file) || project.program.getSourceFile(file)?.text !== source) {
      const previous = project?.program
      const roots = new Set(previous?.getRootFileNames())
      roots.add(file)
      const program = ts.createProgram([...roots], compilerOptions(config), undefined, previous)
      project = { program, loaded: new Set() }
      projects.set(config, project)
    }
    const { program, loaded } = project
    loaded.add(file)
    const current = program.getSourceFile(file)
    if (!current || current.text !== source) throw new Error(`Cannot read current source for ${file}`)
    return rewrite(current, program.getTypeChecker())
  }
}
