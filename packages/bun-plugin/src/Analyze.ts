import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { parentPort } from "node:worker_threads"
import * as ast from "typescript/ast"
import * as ts from "typescript/async"
import type { AnalysisRequest, AnalysisResult } from "./Transform.ts"

let api: ts.API | undefined

function fail(node: ast.Node, reason: string): never {
  const source = node.getSourceFile()
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart())
  throw new Error(`@etsc/bun-plugin: ${source.fileName}:${line + 1}:${character + 1}: ${reason}`)
}

async function inferredKeys(checker: ts.Checker, call: ast.CallExpression, binding: ts.Symbol) {
  const graph = await checker.getTypeAtLocation(call)
  async function returnType(prop: ts.Symbol | undefined) {
    if (!prop) return
    const type = await checker.getTypeOfSymbolAtLocation(prop, call)
    const sig = (await checker.getSignaturesOfType(type, ts.SignatureKind.Call))[0]
    if (sig) return checker.getReturnTypeOfSignature(sig)
  }

  // Match the unique symbol even through aliases of PluginId.
  const namespace = await checker.getAliasedSymbol(binding)
  const id = (await checker.getExportsOfModule(namespace)).find((s) => s.name === "PluginId")
  const brand = id && (await checker.getPropertiesOfType(await checker.getDeclaredTypeOfSymbol(id)))[0]?.escapedName
  if (!brand) return fail(call, "Cannot resolve the PluginId brand.")

  async function keys(field: string) {
    const type = await returnType(await checker.getPropertyOfType(graph, field))
    if (!type) return fail(call, "Cannot resolve PluginGraph. Check imports and TypeScript diagnostics.")
    const found = new Set<string>()
    for (const part of ts.isUnionType(type) ? await type.getTypes() : [type]) {
      if (
        part.flags &
        (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive | ts.TypeFlags.TypeParameter |
          ts.TypeFlags.Conditional)
      ) return fail(call, "Cannot infer requirements from " + await checker.typeToString(part))
      const prop = (await checker.getPropertiesOfType(part)).find((s) => s.escapedName === brand)
      if (!prop) continue
      const key = await returnType(prop)
      if (!key || !ts.isStringLiteralType(key)) {
        return fail(call, "Each PluginId must have a single literal service key.")
      }
      found.add(key.value)
    }
    return found
  }

  const needs = await keys("_R")
  for (const key of await keys("_Provides")) {
    if (needs.has(key)) return fail(call, "Plugin " + key + " cannot wait for itself.")
  }
  return [...needs].sort()
}

async function collectEdits(source: ast.SourceFile, checker: ts.Checker) {
  const calls: Array<ast.CallExpression> = []
  function visit(node: ast.Node) {
    if (ast.isCallExpression(node)) calls.push(node)
    node.forEachChild(visit)
  }
  visit(source)
  const edits: Array<{ at: number; insert: string }> = []
  for (const call of calls) {
    const access = call.expression
    if (!ast.isPropertyAccessExpression(access) || !ast.isIdentifier(access.expression)) continue
    const method = access.name.text
    if (method !== "effect" && method !== "gen") continue
    if (call.arguments.length !== (method === "effect" ? 2 : 1) || call.arguments.some(ast.isSpreadElement)) continue
    const binding = await checker.getSymbolAtLocation(access.expression)
    const spec = await binding?.declarations[0]?.resolve()
    if (!binding || !spec || !ast.isImportSpecifier(spec) || (spec.propertyName ?? spec.name).text !== "Plugin") {
      continue
    }
    const decl = spec.parent.parent.parent
    if (!ast.isImportDeclaration(decl)) continue
    const from = decl.moduleSpecifier
    if (!ast.isStringLiteral(from) || (from.text !== "@etsc/core" && from.text !== "@etsc/bun-plugin/auto")) continue
    const keys = await inferredKeys(checker, call, binding)
    if (!keys.length && from.text === "@etsc/core") continue
    const receiver = access.expression.getText(source)
    const tags = keys.map((key) => `${receiver}.service(${JSON.stringify(key)})()`)
    edits.push({ at: call.arguments.at(-1)!.getStart(source), insert: `[${tags.join(", ")}], ` })
  }
  return edits
}

async function compilerOptions(client: ts.API, file: string) {
  for (let dir = dirname(file);; dir = dirname(dir)) {
    const config = join(dir, "tsconfig.json")
    if (existsSync(config)) return (await client.parseConfigFile(config)).options
    if (dir === dirname(dir)) break
  }
  return {
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ast.ScriptTarget.ESNext,
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true
  }
}

async function analyze(file: string, source: string) {
  const client = api ??= new ts.API()
  const options = await compilerOptions(client, file)
  // Re-read dependencies even if only a helper changed since the last load.
  await using snapshot = await client.createSnapshot({
    createPrograms: [{ rootFiles: [file], compilerOptions: options }]
  })
  const { program, checker } = snapshot.getProjects()[0]!
  const parsed = await program.getSourceFile(file)
  if (!parsed) throw new Error(`@etsc/bun-plugin: Cannot read ${file}`)
  if (parsed.text !== source) throw new Error(`@etsc/bun-plugin: Source changed during analysis of ${file}`)
  return await collectEdits(parsed, checker)
}

parentPort!.on("message", async ({ file, source, ready, reply }: AnalysisRequest) => {
  let result: AnalysisResult
  try {
    result = { edits: await analyze(file, source) }
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) }
  }
  reply.postMessage(result)
  reply.close()
  Atomics.store(ready, 0, 1)
  Atomics.notify(ready, 0)
})
