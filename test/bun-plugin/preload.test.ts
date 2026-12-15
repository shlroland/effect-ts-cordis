import { expect, test } from "bun:test"
import { join } from "node:path"

const fixtures = join(import.meta.dir, "fixtures")
const root = join(import.meta.dir, "../..")

test("the examples preload infers waits for synchronously loaded modules", () => {
  const { BotLive, Database } = require("../../examples/NativePlugins.ts")
  expect(BotLive.nodes[0].requirements).toMatchObject([{ pluginKey: Database.pluginKey }])
}, 60_000)

for (
  const [cwd, args, marker] of [
    [fixtures, ["run", "./Consumer.ts"], "consumer lifecycle verified"],
    [fixtures, ["test", "./Check.ts"], "node requirements verified"],
    [root, ["examples/native-plugin-lifecycle.ts"], "East handled exactly one ping after Database returned"]
  ] as const
) {
  test(`bun ${args.join(" ")} uses the configured @etsc/bun-plugin preload`, async () => {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe"
    })
    const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
    expect(code, out + err).toBe(0)
    expect(out, out + err).toContain(marker)
  }, 60_000)
}
