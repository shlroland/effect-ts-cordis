import { layer, ManifestError, readProfileLayers, resolveBundleDir, resolvePackageDirs } from "@etsc/loader"
import { afterAll, describe, expect, test } from "bun:test"
import { Effect, type FileSystem, type Path } from "effect"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = mkdtempSync(join(tmpdir(), "etsc-host-resolve-"))
const installDir = join(root, "install")
const profileDir = join(root, "profile")
const storeDir = join(root, "store", "etsc-linked")
const installAnchor = join(installDir, "package.json")

const writeJson = (dir: string, value: unknown) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify(value))
}

const writeBundle = (dir: string, name: string, id: string, extra: Record<string, unknown> = {}) => {
  writeJson(dir, {
    name,
    version: "0.0.0",
    dsh: { bundle: { patch: "./cordis.patch.yml" } },
    ...extra
  })
  writeFileSync(join(dir, "cordis.patch.yml"), `- insert:\n    - id: ${id}\n      name: probe\n`)
}

writeJson(installDir, { name: "dsh-app", version: "0.0.0" })
writeBundle(join(installDir, "node_modules", "etsc-in-box"), "etsc-in-box", "from-install")
writeBundle(join(installDir, "node_modules", "@etsc", "scoped"), "@etsc/scoped", "scoped")
writeJson(profileDir, {
  name: "profile",
  dsh: { profile: { bundles: ["etsc-in-box", "etsc-local-only", "etsc-absent"] } }
})
writeBundle(join(profileDir, "node_modules", "etsc-in-box"), "etsc-in-box", "from-profile")
writeBundle(join(profileDir, "node_modules", "etsc-local-only"), "etsc-local-only", "local-only")
writeBundle(join(profileDir, "node_modules", "etsc-sealed"), "etsc-sealed", "sealed", {
  exports: { ".": "./index.js" }
})
writeFileSync(join(profileDir, "node_modules", "etsc-sealed", "index.js"), "")
writeBundle(storeDir, "etsc-linked", "linked")
symlinkSync(storeDir, join(profileDir, "node_modules", "etsc-linked"))

afterAll(() => rmSync(root, { recursive: true, force: true }))

const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer)))

const read = (
  options: { readonly installAnchor?: string; readonly resolveBundle?: (name: string) => string | undefined }
) => provide(readProfileLayers({ dir: profileDir, ...options }))

const resolve = (packageName: string) => provide(resolveBundleDir(packageName, installAnchor, profileDir))

describe("resolveBundleDir", () => {
  test("prefers the installation, then the profile, and misses what neither has", async () => {
    expect(await resolve("etsc-in-box")).toBe(join(installDir, "node_modules", "etsc-in-box"))
    expect(await resolve("etsc-local-only")).toBe(join(profileDir, "node_modules", "etsc-local-only"))
    expect(await resolve("@etsc/scoped")).toBe(join(installDir, "node_modules", "@etsc", "scoped"))
    expect(await resolve("etsc-absent")).toBeUndefined()
  })

  test("resolves a package whose exports omit ./package.json", async () => {
    expect(await resolve("etsc-sealed")).toBe(join(profileDir, "node_modules", "etsc-sealed"))
  })

  test("follows a node_modules symlink", async () => {
    expect(await resolve("etsc-linked")).toBe(join(profileDir, "node_modules", "etsc-linked"))
  })
})

describe("readProfileLayers with an installation anchor", () => {
  test("reads the installation copy, then a profile-only bundle, and skips the rest", async () => {
    const profile = await read({ installAnchor })

    expect(profile.skipped).toEqual([{
      _tag: "SkippedBundle",
      packageName: "etsc-absent",
      reason: "cannot resolve etsc-absent"
    }])
    expect(profile.layers.map((layer) => layer[0])).toMatchObject([
      { _tag: "insert", insert: [{ id: "from-install" }] },
      { _tag: "insert", insert: [{ id: "local-only" }] }
    ])
  })

  test("uses resolveBundle instead of the installation anchor", async () => {
    const profile = await read({
      installAnchor,
      resolveBundle: (packageName) =>
        packageName === "etsc-in-box" ? join(profileDir, "node_modules", "etsc-in-box") : undefined
    })

    expect(profile.layers.map((layer) => layer[0])).toMatchObject([
      { _tag: "insert", insert: [{ id: "from-profile" }] }
    ])
    expect(profile.skipped.map((skipped) => skipped.packageName)).toEqual(["etsc-local-only", "etsc-absent"])
  })

  test("fails when bundles are listed and neither resolver is given", async () => {
    const error = await provide(Effect.flip(readProfileLayers({ dir: profileDir })))

    expect(error).toBeInstanceOf(ManifestError)
    expect(error.message).toContain("installAnchor")
  })
})

describe("resolvePackageDirs", () => {
  const tableRoot = mkdtempSync(join(tmpdir(), "etsc-host-packages-"))
  const install = join(tableRoot, "install")
  const profile = join(tableRoot, "profile")
  writeJson(install, {
    name: "dsh-app",
    dependencies: { shared: "1" },
    peerDependencies: { "peer-pkg": "1" },
    optionalDependencies: { "missing-optional": "1" },
    devDependencies: { "only-dev": "1" }
  })
  writeJson(join(install, "node_modules", "shared"), {
    name: "shared",
    dependencies: { "shared-child": "1" }
  })
  writeJson(join(install, "node_modules", "shared-child"), { name: "shared-child" })
  writeJson(join(install, "node_modules", "peer-pkg"), { name: "peer-pkg" })
  writeJson(join(install, "node_modules", "only-dev"), { name: "only-dev" })
  writeJson(profile, {
    name: "profile",
    dependencies: { shared: "1", "local-only": "1", "@etsc/extra": "1" }
  })
  writeJson(join(profile, "node_modules", "shared"), { name: "shared" })
  writeJson(join(profile, "node_modules", "local-only"), {
    name: "local-only",
    dependencies: { transitive: "1" }
  })
  writeJson(join(profile, "node_modules", "transitive"), { name: "transitive" })
  writeJson(join(profile, "node_modules", "@etsc", "extra"), { name: "@etsc/extra" })
  writeJson(join(profile, "node_modules", "undeclared"), { name: "undeclared" })

  afterAll(() => rmSync(tableRoot, { recursive: true, force: true }))

  test("walks a linked bundle's dependencies from its isolated installation", async () => {
    const isolatedInstall = join(tableRoot, "isolated")
    const bundleModules = join(isolatedInstall, "node_modules", ".store", "bundle", "node_modules")
    const storedBundle = join(bundleModules, "linked-bundle")
    writeJson(isolatedInstall, { name: "isolated", dependencies: { "linked-bundle": "1" } })
    writeJson(storedBundle, { name: "linked-bundle", dependencies: { "bundle-child": "1" } })
    writeJson(join(bundleModules, "bundle-child"), { name: "bundle-child" })
    writeJson(join(isolatedInstall, "node_modules", "bundle-child"), { name: "bundle-child" })
    symlinkSync(storedBundle, join(isolatedInstall, "node_modules", "linked-bundle"), "dir")

    const dirs = await provide(resolvePackageDirs({
      installAnchor: join(isolatedInstall, "package.json"),
      profileDir: profile
    }))

    expect(dirs.get("linked-bundle")).toBe(join(isolatedInstall, "node_modules", "linked-bundle"))
    expect(dirs.get("bundle-child")).toEndWith(join("bundle", "node_modules", "bundle-child"))
  })

  test("keeps the installation copy and adds profile packages it does not supply", async () => {
    const dirs = await provide(resolvePackageDirs({
      installAnchor: join(install, "package.json"),
      profileDir: profile
    }))

    expect(dirs.get("dsh-app")).toBe(install)
    expect(dirs.get("shared")).toBe(join(install, "node_modules", "shared"))
    expect(dirs.get("shared-child")).toBe(join(install, "node_modules", "shared-child"))
    expect(dirs.get("peer-pkg")).toBe(join(install, "node_modules", "peer-pkg"))
    expect(dirs.get("profile")).toBe(profile)
    expect(dirs.get("local-only")).toBe(join(profile, "node_modules", "local-only"))
    expect(dirs.get("transitive")).toBe(join(profile, "node_modules", "transitive"))
    expect(dirs.get("@etsc/extra")).toBe(join(profile, "node_modules", "@etsc", "extra"))
    expect(dirs.has("missing-optional")).toBe(false)
    expect(dirs.has("only-dev")).toBe(false)
    expect(dirs.has("undeclared")).toBe(false)
  })
})
