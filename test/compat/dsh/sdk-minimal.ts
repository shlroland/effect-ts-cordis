import { Schema } from "effect"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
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
const [anchor, profile = "sdk-minimal", mode] = process.argv.slice(2)
assert(anchor, "Usage: bun test/compat/dsh/sdk-minimal.ts <installation/package.json> [sdk-minimal|sdk] [--live]")
assert(profile === "sdk-minimal" || profile === "sdk", "Expected sdk-minimal or sdk")
assert(mode === undefined || mode === "--live", "Expected --live or no mode")
const live = mode === "--live"
if (live) assert(process.env.DEEPSEEK_API_KEY, "Set DEEPSEEK_API_KEY or load it from .env")
const launcher = resolve(import.meta.dir, `../../../examples/dsh-${profile}/Run.ts`)
const marker = live ? `sdk-probe-${crypto.randomUUID()}` : "sdk-tool-probe"
const shell = process.platform === "win32" ? "pwsh" : "bash"
const command = process.platform === "win32" ? `Write-Output ${marker}` : `printf '%s\\n' '${marker}'`
const firstPrompt = live
  ? `Use the ${shell} tool once to run this exact command: ${command}. Then reply with just its output.`
  : "Run the SDK bundle tool probe."
const secondPrompt = live
  ? "Reply with just the exact marker printed by the shell in the previous turn."
  : "Continue the original SDK session."
const model = (live ? process.env.DEEPSEEK_MODEL : undefined) ?? "deepseek-flash"
const decodeEvent = Schema.decodeUnknownSync(Schema.Struct({
  event: Schema.Struct({ type: Schema.String, data: Schema.Unknown })
}))
const decodeMessage = Schema.decodeUnknownSync(Schema.Struct({
  message: Schema.Struct({
    isError: Schema.optionalKey(Schema.Boolean),
    content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }))
  })
}))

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
            command,
            description: "Print the SDK verification marker"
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

function spawnSdk(
  installAnchor: string,
  workspace: string,
  home: string,
  endpoint: string | undefined,
  args: ReadonlyArray<string> = []
) {
  return Bun.spawn([process.execPath, launcher, installAnchor, ...args], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_TELEMETRY_MODE: "DISABLED",
      DSH_PRIMARY_RUNTIME: "",
      ...(endpoint === undefined ? {} : { DEEPSEEK_BASE_URL: endpoint, DEEPSEEK_API_KEY: "sdk-test" })
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    timeout: live ? 120_000 : 30_000
  })
}

async function runSdk(
  installAnchor: string,
  workspace: string,
  home: string,
  endpoint: string | undefined,
  sessionId: string,
  resume: boolean
) {
  const child = spawnSdk(installAnchor, workspace, home, endpoint)
  const frames = readFrames(child.stdout)
  const events: Array<ReturnType<typeof decodeEvent>["event"]> = []
  let nextId = 0

  const request = async (method: string, params?: object) => {
    const id = ++nextId
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    child.stdin.flush()
    while (true) {
      const next = await frames.next()
      if (next.done) break
      const frame = next.value
      if (frame.method === "session.event") events.push(decodeEvent(frame.params).event)
      if (frame.id !== id) continue
      assert.equal(frame.error, undefined, `${method}: ${JSON.stringify(frame.error)}`)
      return frame.result
    }
    throw new Error(`SDK exited before responding to ${method}: ${JSON.stringify(events).slice(-2400)}`)
  }

  try {
    const initialized = await request("initialize", {
      cwd: workspace,
      provider: "deepseek-official",
      model,
      ...(live ? { maxTokens: 2048 } : {})
    })
    assert.match(JSON.stringify(initialized), /deepseek-harness-sdk-runtime/)
    if (resume) await request("session/resume", { sessionId })
    const text = resume ? secondPrompt : firstPrompt
    await request("session/prompt", { sessionId, contentBlocks: [{ type: "text", text }] })
    await request("session/wait", { sessionId })
    const end = events.findLast(({ type }) => type === "turn/end")
    assert.match(JSON.stringify(end ?? null), /"reason":\{"kind":"completed"/)
    const answer = events.filter(({ type }) => type === "assistant/message")
      .flatMap(({ data }) => decodeMessage(data).message.content)
      .filter(({ type }) => type === "text")
      .map(({ text }) => text)
      .join("")
    assert.ok(answer.includes(live ? marker : resume ? "Session resumed." : "Tool verified."), answer)
    if (!resume) {
      const results = events.filter(({ type }) => type === "tool/result")
      const printedMarker = results.some(({ data }) => {
        const { message } = decodeMessage(data)
        return message.isError !== true && message.content.some(({ text }) => text?.split(/\r?\n/).includes(marker))
      })
      assert.ok(printedMarker, JSON.stringify(results))
    }
    if (resume) child.stdin.end()
    else await request("shutdown")
    assert.equal(await child.exited, 0)
  } finally {
    if (child.exitCode === null) child.kill()
    await child.exited
  }
}

const workspace = await mkdtemp(join(tmpdir(), "etsc-sdk-workspace-"))
const home = await mkdtemp(join(tmpdir(), "etsc-sdk-home-"))
const requests: Array<string> = []
const server = live ? undefined : Bun.serve({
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
  const overlay = join(workspace, "sdk-probe.yml")
  await writeFile(overlay, "- id: sdk-app-startup\n  config: { profile: sdk-probe }\n")
  const endpoint = server?.url.origin
  const help = spawnSdk(installAnchor, workspace, home, endpoint, ["--patch", "sdk-probe.yml", "--help"])
  const [helpText, helpCode] = await Promise.all([new Response(help.stdout).text(), help.exited])
  assert.equal(helpCode, 0)
  assert.match(helpText, /^Usage: dsh --profile sdk-probe /)
  assert.equal(requests.length, 0)

  await runSdk(installAnchor, workspace, home, endpoint, sessionId, false)
  await runSdk(installAnchor, workspace, home, endpoint, sessionId, true)
  if (server !== undefined) {
    assert.equal(requests.length, 3)
    const [initial, afterTool, resumed] = requests
    assert.ok(initial?.includes(`"name":${JSON.stringify(shell)}`))
    assert.ok(afterTool?.includes(marker))
    assert.ok(resumed?.includes(firstPrompt))
    assert.ok(resumed?.includes(marker))
    assert.ok(resumed?.includes(secondPrompt))
  }
  process.stdout.write(
    `${profile} initialized, ran its shell tool, and resumed the saved Session${live ? ` with ${model}` : ""}\n`
  )
} finally {
  await server?.stop(true)
  await Promise.all([rm(workspace, { recursive: true, force: true }), rm(home, { recursive: true, force: true })])
}
