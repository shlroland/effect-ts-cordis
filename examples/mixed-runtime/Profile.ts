import { workspaceDependencyPaths } from "@deepseek-ai/dsh-tool-workspace-dependencies"
import type { boot } from "@etsc/app-boot"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export async function withMixedRuntimeProfile<A>(
  format: "toml" | "dsh",
  run: (profile: Parameters<typeof boot>[0], paths: ReturnType<typeof workspaceDependencyPaths>) => Promise<A>
): Promise<A> {
  const profileDir = mkdtempSync(join(tmpdir(), "etsc-mixed-runtime-"))
  try {
    const payload = join(profileDir, "payload")
    const manifest = {
      desktopVersion: "1.0.0",
      platform: process.platform,
      arch: process.arch,
      python: "3.12.14",
      pythonPackages: { "python-docx": "1.2.0" }
    }
    const paths = workspaceDependencyPaths(payload, manifest)
    mkdirSync(dirname(paths.python), { recursive: true })
    mkdirSync(paths.pythonPackages, { recursive: true })
    writeFileSync(paths.python, "fixture")
    writeFileSync(join(payload, "runtime.json"), JSON.stringify(manifest))
    writeFileSync(join(profileDir, "package.json"), "{\"private\":true}")
    for (const file of format === "toml" ? ["profile.toml"] : ["cordis.yml", "cordis.patch.yml"]) {
      const contents = readFileSync(join(import.meta.dir, file), "utf8")
      writeFileSync(join(profileDir, file), contents.replace("\"PAYLOAD_PATH\"", JSON.stringify(payload)))
    }
    const startup = { profileDir, installAnchor: join(import.meta.dir, "package.json") }
    return await run(
      format === "dsh" ? { ...startup, format, dshHome: join(profileDir, "home") } : { ...startup, format },
      paths
    )
  } finally {
    rmSync(profileDir, { force: true, recursive: true })
  }
}
