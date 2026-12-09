import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const [anchor] = process.argv.slice(2)
assert(anchor, "Usage: bun test/compat/dsh/web.ts <installation/package.json>")
const installAnchor = resolve(anchor)
const playwright = createRequire(installAnchor).resolve("playwright-core")
const { chromium } = await import(pathToFileURL(playwright).href)
const launcher = resolve(import.meta.dir, "../../../examples/dsh-web/Run.ts")
const prompt = "ETSC Web chat probe"
const reply = "The official Web App answered through ETSC."
const failedReply = "The Web shell tool failed."
const shell = process.platform === "win32" ? "pwsh" : "bash"
const marker = "etsc-web-pty-ready"
const command = process.platform === "win32"
  ? "Write-Output ('etsc-web-' + 'pty-ready')"
  : "printf '%s%s\\n' etsc-web- pty-ready"
let toolResult: string | undefined

function modelResponse(model: string, text: string | undefined) {
  const frames = [
    {
      type: "message_start",
      message: { id: "msg_web", model, usage: { input_tokens: 100, output_tokens: 0 } }
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: text === undefined
        ? { type: "tool_use", id: "toolu_web", name: shell, input: {} }
        : { type: "text", text: "" }
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: text === undefined
        ? {
          type: "input_json_delta",
          partial_json: JSON.stringify({ command, description: "Print the Web PTY marker" })
        }
        : { type: "text_delta", text }
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: text === undefined ? "tool_use" : "end_turn" },
      usage: { output_tokens: 12 }
    },
    { type: "message_stop" }
  ]
  return new Response(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  })
}

async function loginUrl(stdout: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let output = ""
  for await (const chunk of stdout.values({ preventCancel: true })) {
    output += decoder.decode(chunk, { stream: true })
    const url = /^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)\r?\n/m.exec(output)?.[1]
    if (url !== undefined) return url
  }
  throw new Error("Web App exited before printing its login URL")
}

const scratch = await realpath(await mkdtemp(join(tmpdir(), "etsc-dsh-web-")))
const workspace = join(scratch, "workspace")
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    assert.equal(new URL(request.url).pathname, "/v1/messages")
    const body = await request.text()
    const { model } = JSON.parse(body)
    if (body.includes("\"type\":\"tool_result\"") && body.includes("\"tool_use_id\":\"toolu_web\"")) {
      toolResult = body
      return modelResponse(model, body.includes(marker) ? reply : failedReply)
    }
    return modelResponse(model, body.includes(prompt) && body.includes(`"name":"${shell}"`) ? undefined : "Web chat")
  }
})

try {
  await mkdir(workspace)
  const child = Bun.spawn([process.execPath, launcher, installAnchor, "--no-open", "--port", "0"], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_HOME: join(scratch, "home"),
      DSH_TELEMETRY_MODE: "DISABLED",
      DSH_PRIMARY_RUNTIME: "",
      DEEPSEEK_BASE_URL: server.url.origin,
      DEEPSEEK_API_KEY: "web-test"
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 60_000
  })
  try {
    const url = await loginUrl(child.stdout)
    const browser = await chromium.launch({ channel: "chrome", timeout: 15_000 })
    try {
      const page = await browser.newPage({ locale: "en-US" })
      page.setDefaultTimeout(15_000)
      const response = await page.goto(url).catch(() => undefined)
      assert(response?.ok(), "Could not open the signed Web App login URL")
      assert.equal(await page.title(), "DeepSeek Harness")
      await page.locator("[data-composer-input][contenteditable=\"true\"]").fill(prompt)
      await page.getByRole("button", { name: "Send message", exact: true }).click()
      await page.locator("p").filter({
        hasText: /The official Web App answered through ETSC\.|The Web shell tool failed\./
      })
        .waitFor()
      assert(
        toolResult?.includes(marker),
        toolResult?.includes("PTY shell exited during startup")
          ? "PTY shell exited during startup"
          : "The shell marker did not reach the model in the Web tool result"
      )
      const renderedReply = page.locator("p").filter({ hasText: reply })
      await page.reload()
      await renderedReply.waitFor()
      process.stdout.write(
        "Official DSH Web App verified: authenticated chat, PTY tool result, model reply, and history after reload.\n"
      )
    } finally {
      await browser.close()
    }
  } finally {
    if (child.exitCode === null) child.kill()
    await child.exited
  }
} finally {
  await server.stop(true)
  await rm(scratch, { recursive: true, force: true })
}
