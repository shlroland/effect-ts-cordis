import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

test("a failed startup releases resources before returning the error to a still-running host", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".profile-"))
  try {
    const plugin = join(dir, "node_modules", "boot-probe")
    const marker = join(dir, "lifecycle")
    mkdirSync(plugin, { recursive: true })
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "boot-probe": "1.0.0" } }))
    writeFileSync(join(dir, "profile.toml"), "[[plugins]]\nid = 'probe'\nname = 'boot-probe'\n")
    writeFileSync(join(plugin, "package.json"), JSON.stringify({ main: "./index.ts" }))
    writeFileSync(
      join(plugin, "index.ts"),
      `import { Plugin } from "@etsc/core"
import { Effect } from "effect"
import { writeFileSync } from "node:fs"

const Ready = Plugin.service("boot-probe/ready")
export const plugin = () => Plugin.mergeAll(
  Plugin.effect(Ready, function*() {
    yield* Effect.acquireRelease(
      Effect.sync(() => writeFileSync(${JSON.stringify(marker)}, "started")),
      () => Effect.sync(() => writeFileSync(${JSON.stringify(marker)}, "released"))
    )
    return true
  }),
  Plugin.gen([Ready], function*() {
    yield* Effect.fail(new Error("probe rejected startup"))
  })
)
`
    )

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const error = yield* Effect.flip(boot({ profileDir: dir }))
      expect(error._tag).toBe("ChildFailed")
      expect(readFileSync(marker, "utf8")).toBe("released")
    })))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
