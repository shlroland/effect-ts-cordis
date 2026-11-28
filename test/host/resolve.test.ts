import { layer, ManifestError, readProfileLayers, resolveBundleDir } from "@etsc/host"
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
