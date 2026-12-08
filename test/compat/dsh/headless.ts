import { Schema } from "effect"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const [anchor] = process.argv.slice(2)
assert(anchor, "Usage: bun test/compat/dsh/headless.ts <installation/package.json>")
const installAnchor = resolve(anchor)
const launcher = resolve(import.meta.dir, "../../../examples/dsh-headless/Run.ts")
const scratch = await mkdtemp(join(tmpdir(), "etsc-headless-"))
const workspace = join(scratch, "workspace")
const grant = join(scratch, "grant")
const home = join(scratch, "home")
const task = "What is the headless startup probe?"
const answer = "The headless startup probe worked."
const model = "deepseek-flash"
const requests: Array<{ readonly path: string; readonly body: string }> = []
const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(Schema.Unknown),
  reason: Schema.optionalKey(Schema.Unknown)
})))

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    requests.push({ path: new URL(request.url).pathname, body: await request.text() })
    const events = [
      { type: "message_start", message: { id: "msg_headless", model, usage: { input_tokens: 50, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
      { type: "message_stop" }
    ]
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" }
    })
  }
})

async function run(...args: Array<string>) {
  const child = Bun.spawn([process.execPath, launcher, installAnchor, ...args], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_TELEMETRY_MODE: "DISABLED",
      DSH_PERMISSION_MODE: "workspace-write",
      DEEPSEEK_BASE_URL: server.url.origin,
      DEEPSEEK_API_KEY: "headless-test"
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe"
  })
  const deadline = setTimeout(() => child.kill(), 30_000)
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text()
    ])
    assert.equal(code, 0, stdout + stderr)
    return stdout
  } finally {
    clearTimeout(deadline)
  }
}

try {
  await Promise.all([mkdir(workspace), mkdir(grant), mkdir(home)])
  assert.match(await run("--help"), /Usage: dsh --profile headless/)
  assert.equal(requests.length, 0)

  const stdout = await run("--json", "--add-dir", grant, task)
  const frames = stdout.trim().split("\n").map((line) => decodeFrame(line))
  const final = frames.find((frame) => frame.type === "final")
  assert(final, stdout)
  assert.equal(final.text, answer)
  assert.deepEqual(final.reason, { kind: "completed" })
  assert.ok(requests.some(({ path, body }) => path === "/v1/messages" && body.includes(task)))
  process.stdout.write(
    "headless displayed help, resolved the CLI task and directory grant, and completed a model turn\n"
  )
} finally {
  await server.stop(true)
  await rm(scratch, { recursive: true, force: true })
}
