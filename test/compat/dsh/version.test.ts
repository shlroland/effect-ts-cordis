import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { PINNED_VERSION } from "./dsh-host.ts"

test("workspace and standalone examples pin the same exact DSH release candidate", async () => {
  expect(PINNED_VERSION).toMatch(/^\d+\.\d+\.\d+-rc\.\d+$/)
  const root = resolve(import.meta.dir, "../../..")
  const manifests = ["examples/*/package.json", "examples/*/*/package.json"].flatMap((pattern) =>
    Array.from(new Bun.Glob(pattern).scanSync({ cwd: root }))
  )
  expect(manifests).toContain("examples/mixed-runtime/package.json")
  expect(manifests).toContain("examples/dsh-web/install/package.json")
  for (const path of manifests) {
    const manifest = await Bun.file(resolve(root, path)).json()
    for (const group of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [name, version] of Object.entries(manifest[group] ?? {})) {
        if (name.startsWith("@deepseek-ai/dsh-")) expect(version, `${path} ${name}`).toBe(PINNED_VERSION)
      }
    }
    for (const name of Object.keys(manifest.patchedDependencies ?? {})) {
      if (name.startsWith("@deepseek-ai/dsh-")) expect(name, path).toEndWith(`@${PINNED_VERSION}`)
    }
  }
})
