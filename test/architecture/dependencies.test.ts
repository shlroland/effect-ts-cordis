import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import * as ts from "typescript/ast"
import { API } from "typescript/async"
import { workspaces } from "../../package.json"

interface Manifest {
  readonly name: string
  readonly private?: boolean
  readonly dependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
}

const root = resolve(import.meta.dir, "../..")
const packages = workspaces.packages.flatMap((pattern) =>
  Array.from(new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root }), (path) => ({
    dir: dirname(path),
    manifest: JSON.parse(readFileSync(join(root, path), "utf8")) as Manifest
  }))
)

function dependencies(pkg: Manifest) {
  return new Set(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }))
}

// Bound the entire reachable workspace graph, including paths through a shared library.
const runtimeDependencies = ["@etsc/core", "@etsc/event", "@etsc/shared", "@etsc/session-persistence"]
const allowed = new Map([
  ["@etsc/event", new Set<string>()],
  ["@etsc/core", new Set(["@etsc/event", "@etsc/shared"])],
  ["@etsc/agent-runtime", new Set(runtimeDependencies)],
  ["@etsc/token-meter", new Set(["@etsc/agent-runtime", ...runtimeDependencies])],
  ["@etsc/agent-headless", new Set(["@etsc/agent-runtime", ...runtimeDependencies])]
])

function graphProblems(manifests: ReadonlyArray<Manifest>) {
  const graph = new Map(manifests.map((pkg) => [pkg.name, dependencies(pkg)]))
  const problems = new Set<string>()
  for (const start of graph.keys()) {
    const boundary = allowed.get(start)
    const seen = new Set<string>()
    function visit(name: string, path: ReadonlyArray<string>) {
      if (seen.has(name)) return
      seen.add(name)
      for (const dep of graph.get(name)!) {
        if (!graph.has(dep)) continue
        const next = [...path, dep]
        if (dep === start) problems.add(`cycle: ${next.join(" -> ")}`)
        else if (boundary && !boundary.has(dep)) problems.add(`forbidden dependency: ${next.join(" -> ")}`)
        else visit(dep, next)
      }
    }
    visit(start, [start])
  }
  return [...problems]
}

function moduleSpecifier(node: ts.Node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal
  if (ts.isExternalModuleReference(node)) return node.expression
  if (ts.isCallExpression(node)) {
    const callee = node.expression
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
      return node.arguments[0]
    }
  }
  return undefined
}

async function sourceProblems(api: API, pkg: Manifest, dir: string, file: string, text: string) {
  const declared = dependencies(pkg)
  await using parsed = await api.createSourceFile(file, text)
  const source = parsed.sourceFile
  const problems: Array<string> = []
  function check(specifier: string) {
    if (specifier.startsWith(".") || isAbsolute(specifier)) {
      const target = relative(dir, resolve(dirname(file), specifier))
      if (target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target)) return "path leaves package"
      return
    }
    if (isBuiltin(specifier) || specifier === "bun" || specifier.startsWith("bun:")) return
    const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/")
    if (name !== pkg.name && !declared.has(name)) return `missing ${name} in ${dir}/package.json`
  }
  function visit(node: ts.Node) {
    const specifier = moduleSpecifier(node)
    if (specifier && (ts.isStringLiteral(specifier) || ts.isNoSubstitutionTemplateLiteral(specifier))) {
      const error = check(specifier.text)
      if (error) {
        const { line } = source.getLineAndCharacterOfPosition(specifier.getStart(source))
        problems.push(`${file}:${line + 1} ${specifier.text} — ${error}`)
      }
    }
    node.forEachChild(visit)
  }
  visit(source)
  return problems
}

test("workspace dependencies are acyclic and keep core and agent-runtime below their plugins", () => {
  const manifests = packages.map(({ manifest }) => manifest)
  for (const name of allowed.keys()) expect(manifests.some((pkg) => pkg.name === name)).toBe(true)
  expect(graphProblems(manifests)).toEqual([])
})

test("agent-runtime relies on Effect AI and leaves provider SDKs to adapters", () => {
  const runtime = packages.find(({ manifest }) => manifest.name === "@etsc/agent-runtime")
  if (!runtime) throw new Error("missing @etsc/agent-runtime")
  const external = [...dependencies(runtime.manifest)].filter((name) => !runtimeDependencies.includes(name))
  expect(external).toEqual(["effect"])
})

test("published libraries import only local files and declared dependencies", async () => {
  await using api = new API()
  const sources = new Bun.Glob("src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}")
  const problems: Array<string> = []
  for (const { dir, manifest } of packages) {
    if (manifest.private) continue
    const files = [...sources.scanSync({ cwd: join(root, dir) })]
    expect(files.length, dir).toBeGreaterThan(0)
    for (const path of files) {
      const file = join(dir, path)
      problems.push(...await sourceProblems(api, manifest, dir, file, readFileSync(join(root, file), "utf8")))
    }
  }
  expect(problems).toEqual([])
})

test("the headless entry stays usable without the permissions plugin", () => {
  expect(graphProblems([
    { name: "@etsc/agent-headless", optionalDependencies: { "@etsc/agent-permissions": "*" } },
    { name: "@etsc/agent-permissions" }
  ])).toContain("forbidden dependency: @etsc/agent-headless -> @etsc/agent-permissions")
})

test("a declared plugin dependency cannot bypass the boundary through a shared package", () => {
  expect(graphProblems([
    { name: "@etsc/agent-runtime", dependencies: { "@etsc/shared": "*" } },
    { name: "@etsc/shared", peerDependencies: { "@etsc/agent-headless": "*" } },
    { name: "@etsc/agent-headless", optionalDependencies: { "@etsc/agent-runtime": "*" } }
  ])).toContain("forbidden dependency: @etsc/agent-runtime -> @etsc/shared -> @etsc/agent-headless")
  expect(graphProblems([
    { name: "a", dependencies: { b: "*" } },
    { name: "b", optionalDependencies: { a: "*" } }
  ])).toContain("cycle: a -> b -> a")
})

test("source checks include type imports, re-exports and literal module loads", async () => {
  await using api = new API()
  const dir = "packages/agent-runtime"
  const file = join(dir, "src", "example.ts")
  const problems = await sourceProblems(
    api,
    { name: "@etsc/agent-runtime", peerDependencies: { effect: "*" } },
    dir,
    file,
    `
    import type { ApprovalRequest } from "@etsc/agent-permissions"
    export * from "../../agent-headless/src/Snapshot.ts"
    type T = import("undeclared/types").T
    const module = await import("@scope/pkg/subpath")
    require("other")
    import type { OpenAiClient } from "@effect/ai-openai"
    const sdk = await import("openai/resources")
    await import(\`undeclared-template/subpath\`)
    import legacy = require("undeclared-legacy")
    import "effect/ai"
    import "effect/Schema"
    import "node:path"
    import "./local.ts"
    // import "ignored"
  `
  )
  expect(problems).toEqual([
    `${file}:2 @etsc/agent-permissions — missing @etsc/agent-permissions in ${dir}/package.json`,
    `${file}:3 ../../agent-headless/src/Snapshot.ts — path leaves package`,
    `${file}:4 undeclared/types — missing undeclared in ${dir}/package.json`,
    `${file}:5 @scope/pkg/subpath — missing @scope/pkg in ${dir}/package.json`,
    `${file}:6 other — missing other in ${dir}/package.json`,
    `${file}:7 @effect/ai-openai — missing @effect/ai-openai in ${dir}/package.json`,
    `${file}:8 openai/resources — missing openai in ${dir}/package.json`,
    `${file}:9 undeclared-template/subpath — missing undeclared-template in ${dir}/package.json`,
    `${file}:10 undeclared-legacy — missing undeclared-legacy in ${dir}/package.json`
  ])
})
