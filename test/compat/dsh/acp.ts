import {
  client,
  methods,
  ndJsonStream,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  PROTOCOL_VERSION,
  type SessionNotification
} from "@agentclientprotocol/sdk"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const [anchor] = process.argv.slice(2)
assert(anchor, "Usage: bun test/compat/dsh/acp.ts <installation/package.json>")
const installAnchor = resolve(anchor)
const launcher = resolve(import.meta.dir, "../../../examples/dsh-acp/Run.ts")
const initialPrompt = "Run the ACP compatibility probe."
const resumedPrompt = "Continue the ACP compatibility probe."
const cancelPrompt = "Pause mid-response for the cancellation probe."
const marker = "etsc-acp-tool-probe"
const initialReply = "ACP tool verified."
const resumedReply = "ACP session resumed."
const partialReply = "ACP cancellation probe started."
const model = "deepseek-v4-flash"
const shell = process.platform === "win32" ? "pwsh" : "bash"
const command = process.platform === "win32" ? `Write-Output ${marker}` : `printf '%s\\n' '${marker}'`
const requests: Array<string> = []
const cancellationRequest = Promise.withResolvers<void>()

function modelResponse(index: number) {
  const tool = index === 0
  const cancel = index === 3
  const text = index === 1 ? initialReply : index === 2 ? resumedReply : partialReply
  const events = [
    {
      type: "message_start",
      message: { id: `msg_acp_${index}`, model, usage: { input_tokens: 100, output_tokens: 0 } }
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool ? { type: "tool_use", id: "toolu_acp", name: shell, input: {} } : { type: "text", text: "" }
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? {
          type: "input_json_delta",
          partial_json: JSON.stringify({ command, description: "Print the ACP probe marker" })
        }
        : { type: "text_delta", text }
    },
    { type: "content_block_stop", index: 0 }
  ]
  const frames = cancel ? events : [
    ...events,
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 8 } },
    { type: "message_stop" }
  ]
  return new Response(
    new ReadableStream({
      start(controller) {
        const sse = frames.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
        controller.enqueue(new TextEncoder().encode(sse))
        if (!cancel) controller.close()
      }
    }),
    { headers: { "content-type": "text/event-stream" } }
  )
}

const scratch = await realpath(await mkdtemp(join(tmpdir(), "etsc-acp-")))
const workspace = join(scratch, "workspace")
const home = join(scratch, "home")
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(request) {
    assert.equal(new URL(request.url).pathname, "/v1/messages")
    const index = requests.push(await request.text()) - 1
    if (index === 3) cancellationRequest.resolve()
    return modelResponse(index)
  }
})

function spawnAcp(...args: Array<string>) {
  return Bun.spawn([process.execPath, launcher, installAnchor, ...args], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_TELEMETRY_MODE: "DISABLED",
      DSH_PRIMARY_RUNTIME: "",
      DSH_PERMISSION_MODE: "workspace-write",
      DEEPSEEK_BASE_URL: server.url.origin,
      DEEPSEEK_API_KEY: "acp-test"
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 30_000
  })
}

async function runAcp(sessionId?: string) {
  const child = spawnAcp()
  const [output, captured] = child.stdout.tee()
  const transcript = new Response(captured).text()
  const updates: Array<SessionNotification> = []
  const input = new WritableStream<Uint8Array>({
    async write(bytes) {
      child.stdin.write(bytes)
      await child.stdin.flush()
    }
  })
  const connection = client({ name: "etsc-acp-smoke" })
    .onNotification(methods.client.session.update, ({ params }) => void updates.push(params))
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      const approval = params.toolCall.title === shell
        ? params.options.find(({ kind }) => kind === "allow_once")
        : undefined
      return approval === undefined
        ? { outcome: { outcome: "cancelled" } }
        : { outcome: { outcome: "selected", optionId: approval.optionId } }
    })
    .connect(ndJsonStream(input, output))
  const { agent } = connection
  const { session } = methods.agent
  const workspaceParams = { cwd: workspace, mcpServers: [] }
  try {
    const initialized = await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION })
    assert.equal(initialized.protocolVersion, PROTOCOL_VERSION)
    assert(initialized.agentCapabilities?.sessionCapabilities?.resume)
    const id = sessionId ?? (await agent.request<NewSessionResponse, NewSessionRequest>(session.new, workspaceParams))
      .sessionId
    if (sessionId !== undefined) {
      const { sessions } = await agent.request(session.list, { cwd: workspace })
      assert(sessions.some((entry) => entry.sessionId === id && entry.cwd === workspace))
      await agent.request(session.resume, { ...workspaceParams, sessionId: id })
    }

    const prompt = (text: string) =>
      agent.request<PromptResponse, PromptRequest>(session.prompt, { sessionId: id, prompt: [{ type: "text", text }] })
    const result = await prompt(sessionId === undefined ? initialPrompt : resumedPrompt)
    assert.equal(result.stopReason, "end_turn")
    const text = updates.flatMap(({ update }) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : []
    ).join("")
    assert.equal(text, sessionId === undefined ? initialReply : resumedReply)
    assert(updates.every((notification) => notification.sessionId === id))
    if (sessionId === undefined) {
      assert(updates.some(({ update }) => update.sessionUpdate === "tool_call"))
      assert(updates.some(({ update }) => update.sessionUpdate === "tool_call_update" && update.status === "completed"))
      await agent.request(session.close, { sessionId: id })
    } else {
      const [cancelled] = await Promise.all([
        prompt(cancelPrompt),
        Promise.race([
          cancellationRequest.promise,
          connection.closed.then(() => {
            throw new Error("ACP disconnected before sending the cancellation probe to the model")
          })
        ]).then(() => agent.notify(session.cancel, { sessionId: id }))
      ])
      assert.equal(cancelled.stopReason, "cancelled")
    }
    await child.stdin.end()
    assert.equal(await child.exited, 0)
    for (const line of (await transcript).trim().split("\n")) {
      const frame: unknown = JSON.parse(line)
      assert(frame !== null && typeof frame === "object" && "jsonrpc" in frame && frame.jsonrpc === "2.0", line)
    }
    return id
  } finally {
    connection.close()
    if (child.exitCode === null) child.kill()
    await child.exited
    await transcript.catch(() => undefined)
  }
}

try {
  await Promise.all([mkdir(workspace), mkdir(home)])
  const help = spawnAcp("--help")
  const [helpText, helpCode] = await Promise.all([new Response(help.stdout).text(), help.exited])
  assert.equal(helpCode, 0)
  assert.match(helpText, /^Usage: dsh --profile acp /)
  assert.equal(requests.length, 0)

  await runAcp(await runAcp())
  assert.equal(requests.length, 4)
  assert(requests[0]?.includes(initialPrompt))
  assert(requests[1]?.includes(`"type":"tool_result"`) && requests[1].includes(marker))
  assert(
    requests[2]?.includes(initialPrompt) && requests[2].includes(initialReply) && requests[2].includes(resumedPrompt)
  )
  assert(requests[3]?.includes(cancelPrompt))
  process.stdout.write(
    "ACP initialized, streamed a tool turn, resumed its saved session, and cancelled an active prompt\n"
  )
} finally {
  await server.stop(true)
  await rm(scratch, { recursive: true, force: true })
}
