import { expect, test } from "bun:test"
import { join } from "node:path"

for (
  const [command, file, marker] of [
    ["run", "./Consumer.ts", "consumer lifecycle verified"],
    ["test", "./Check.ts", "node requirements verified"]
  ] as const
) {
  test(`bun ${command} uses the configured @etsc/bun-plugin preload`, async () => {
    const child = Bun.spawn([process.execPath, command, file], {
      cwd: join(import.meta.dir, "fixtures"),
      stdout: "pipe",
      stderr: "pipe"
    })
    const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
    expect(code, out + err).toBe(0)
    expect(out, out + err).toContain(marker)
  }, 60_000)
}
