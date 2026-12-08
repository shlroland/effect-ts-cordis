import { Schema } from "effect"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const RpcFrame = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.Number),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Unknown)
})
const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(RpcFrame))
const marker = "sdk-minimal-tool-probe"
const shell = process.platform === "win32" ? "pwsh" : "bash"
const firstPrompt = "Run the SDK bundle tool probe."
const secondPrompt = "Continue the original SDK session."
const model = "deepseek-flash"

async function* readFrames(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) yield decodeFrame(line)
  }
  assert.equal(buffer, "", "Unterminated SDK frame")
}

function modelResponse(index: number) {
  const tool = index === 0
  const events = [
    { type: "message_start", message: { id: `msg_${index}`, model, usage: { input_tokens: 100, output_tokens: 0 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool ? { type: "tool_use", id: "toolu_sdk", name: shell, input: {} } : { type: "text", text: "" }
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? {
          type: "input_json_delta",
          partial_json: JSON.stringify({
            command: process.platform === "win32" ? `Write-Output ${marker}` : `printf '%s\\n' ${marker}`
          })
        }
        : { type: "text_delta", text: index === 1 ? "Tool verified." : "Session resumed." }
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 8 } },
    { type: "message_stop" }
  ]
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  })
}

async function runSdk(
  installAnchor: string,
  workspace: string,
  home: string,
  endpoint: string,
  sessionId: string,
  resume: boolean
) {
  const launcher = resolve(import.meta.dir, "../../../examples/dsh-sdk-minimal/Run.ts")
  const child = Bun.spawn([process.execPath, launcher, installAnchor], {
    cwd: workspace,
    env: { ...process.env, DSH_HOME: home, DEEPSEEK_BASE_URL: endpoint, DEEPSEEK_API_KEY: "sdk-minimal-test" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit"
  })
  const deadline = setTimeout(() => child.kill(), 30_000)
  const frames = readFrames(child.stdout)
  const notifications: Array<unknown> = []
  let nextId = 0

  const request = async (method: string, params?: object) => {
    const id = ++nextId
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    child.stdin.flush()
    while (true) {
      const next = await frames.next()
      if (next.done) break
      const frame = next.value
      if (frame.method === "session.event") notifications.push(frame.params)
      if (frame.id !== id) continue
      assert.equal(frame.error, undefined, `${method}: ${JSON.stringify(frame.error)}`)
      return frame.result
    }
    throw new Error(`SDK exited before responding to ${method}: ${JSON.stringify(notifications).slice(-2400)}`)
  }

  try {
    const initialized = await request("initialize", { cwd: workspace, provider: "deepseek-official", model })
    assert.match(JSON.stringify(initialized), /deepseek-harness-sdk-runtime/)
    if (resume) await request("session/resume", { sessionId })
    const text = resume ? secondPrompt : firstPrompt
    await request("session/prompt", { sessionId, contentBlocks: [{ type: "text", text }] })
    await request("session/wait", { sessionId })
    const events = JSON.stringify(notifications)
    assert.match(events, /"type":"turn\/end"/)
    assert.ok(events.includes(resume ? "Session resumed." : "Tool verified."))
    if (!resume) {
      assert.match(events, /"type":"tool\/result"/)
      assert.ok(events.includes(marker))
    }
    if (resume) child.stdin.end()
    else await request("shutdown")
    assert.equal(await child.exited, 0)
  } finally {
    clearTimeout(deadline)
    if (child.exitCode === null) child.kill()
    await child.exited
  }
}

const [anchor] = process.argv.slice(2)
assert(anchor, "Usage: bun test/compat/dsh/sdk-minimal.ts <installation/package.json>")
const workspace = await mkdtemp(join(tmpdir(), "etsc-sdk-minimal-workspace-"))
const home = await mkdtemp(join(tmpdir(), "etsc-sdk-minimal-home-"))
const requests: Array<string> = []
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    assert.equal(new URL(request.url).pathname, "/v1/messages")
    const index = requests.length
    const body = JSON.stringify(await request.json())
    requests.push(body)
    return modelResponse(index)
  }
})
try {
  const sessionId = crypto.randomUUID()
  const installAnchor = resolve(anchor)
  await runSdk(installAnchor, workspace, home, server.url.origin, sessionId, false)
  await runSdk(installAnchor, workspace, home, server.url.origin, sessionId, true)
  assert.equal(requests.length, 3)
  const [initial, afterTool, resumed] = requests
  assert.ok(initial?.includes(`"name":${JSON.stringify(shell)}`))
  assert.ok(afterTool?.includes(marker))
  assert.ok(resumed?.includes(firstPrompt))
  assert.ok(resumed?.includes(marker))
  assert.ok(resumed?.includes(secondPrompt))
  process.stdout.write("sdk-minimal initialized, ran its shell tool, and resumed the saved Session\n")
} finally {
  await server.stop(true)
  await Promise.all([rm(workspace, { recursive: true, force: true }), rm(home, { recursive: true, force: true })])
}
