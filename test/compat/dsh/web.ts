import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const [anchor, mode] = process.argv.slice(2)
assert(
  anchor && (mode === undefined || mode === "--native" || mode === "--demo"),
  "Usage: bun test/compat/dsh/web.ts <installation/package.json> [--native|--demo]"
)
const native = mode === "--native"
const demo = mode === "--demo"
const installAnchor = resolve(anchor)
const playwright = createRequire(installAnchor).resolve("playwright-core")
const { chromium } = await import(pathToFileURL(playwright).href)
const launcher = resolve(
  import.meta.dir,
  "../../../examples/dsh-web",
  demo ? "RunDemo.ts" : native ? "RunNative.ts" : "Run.ts"
)
const prompt = "ETSC Web chat probe"
const reply = "The official Web App answered through ETSC."
const failedReply = "The Web shell tool failed."
const shell = process.platform === "win32" ? "pwsh" : "bash"
const marker = "etsc-web-pty-ready"
const command = process.platform === "win32"
  ? "Write-Output ('etsc-web-' + 'pty-ready')"
  : "printf '%s%s\\n' etsc-web- pty-ready"
let toolResult: string | undefined
const nativePrefix = "The native ETSC AgentLoop"
const nativeTail = " answered through the official Web App."
const continued = "The native AgentLoop remembered the earlier turn."
const lowReply = "The native AgentLoop answered with low reasoning."
const finishNativeReply = Promise.withResolvers<void>()
const nativeEfforts: Array<string | undefined> = []

function nativeModelResponse(model: string, turn: number) {
  const id = `resp_web_${turn}`
  const response = { id, model, created_at: 1 }
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      async start(controller) {
        const send = (type: string, payload: object) =>
          controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`))
        const delta = (text: string) =>
          send("response.output_text.delta", { item_id: id, output_index: 0, content_index: 0, delta: text })
        send("response.created", { response })
        delta(turn === 1 ? nativePrefix : turn === 2 ? continued : lowReply)
        if (turn === 1) {
          await finishNativeReply.promise
          delta(nativeTail)
        }
        send("response.completed", { response })
        controller.close()
      }
    }),
    { headers: { "content-type": "text/event-stream" } }
  )
}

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
    const path = new URL(request.url).pathname
    const body = await request.text()
    const { model, reasoning } = JSON.parse(body)
    if (native && path === "/responses") {
      const turn = nativeEfforts.push(reasoning?.effort)
      assert(body.includes(prompt))
      if (turn > 1) assert(body.includes(nativePrefix) && body.includes("Continue the native Web probe"))
      return nativeModelResponse(model, turn)
    }
    assert.equal(path, "/v1/messages")
    if (native) return modelResponse(model, "Web chat")
    if (body.includes("\"type\":\"tool_result\"") && body.includes("\"tool_use_id\":\"toolu_web\"")) {
      toolResult = body
      return modelResponse(model, body.includes(marker) ? reply : failedReply)
    }
    return modelResponse(model, body.includes(prompt) && body.includes(`"name":"${shell}"`) ? undefined : "Web chat")
  }
})

try {
  await mkdir(workspace)
  if (native) {
    for (const help of [true, false]) {
      const invalidKey = "invalid test credential"
      const probe = Bun.spawn([
        process.execPath,
        "--no-env-file",
        launcher,
        installAnchor,
        ...(help ? ["--help"] : []),
        "--no-open",
        "--port",
        "0"
      ], {
        cwd: workspace,
        env: {
          HOME: scratch,
          PATH: process.env.PATH,
          DSH_HOME: join(scratch, "startup"),
          DSH_TELEMETRY_MODE: "DISABLED",
          DEEPSEEK_BASE_URL: server.url.origin,
          ...(help ? {} : { DEEPSEEK_API_KEY: invalidKey })
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000
      })
      const [code, stdout, stderr] = await Promise.all([
        probe.exited,
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text()
      ])
      const output = stdout + stderr
      assert.equal(code, help ? 0 : 1)
      assert(output.includes(help ? "Usage:" : "DEEPSEEK_API_KEY"))
      assert(!output.includes(invalidKey))
      assert(!output.includes("dsh web: "))
      assert.equal(nativeEfforts.length, 0)
    }
  }
  const runtime = demo ? ["node", "--experimental-transform-types"] : [process.execPath]
  const child = Bun.spawn([...runtime, launcher, installAnchor, "--no-open", "--port", "0"], {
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
    timeout: demo ? 120_000 : 60_000
  })
  try {
    const url = await loginUrl(child.stdout)
    if (demo) {
      const origin = new URL(url).origin
      assert.equal((await fetch(`${origin}/etsc/runtime`)).status, 401)
      assert.equal((await fetch(`${origin}/etsc/ping`, { method: "POST" })).status, 401)
    }
    const browser = await chromium.launch({ channel: "chrome", timeout: 15_000 })
    try {
      const page = await browser.newPage({ locale: "en-US" })
      page.setDefaultTimeout(demo ? 30_000 : 15_000)
      const response = await page.goto(url).catch(() => undefined)
      assert(response?.ok(), "Could not open the signed Web App login URL")
      let instance: string | undefined
      const inspectDemo = async (count: number) => {
        assert.match(await page.title(), /ETSC/)
        const host = page.locator("#etsc-host").filter({ hasText: "ETSC" })
        await host.waitFor()
        const bar = await host.boundingBox()
        const root = await page.locator("#root").boundingBox()
        assert(bar && root && bar.y + bar.height <= root.y, "ETSC bar overlaps the DSH Web App")
        assert(root.y + root.height <= page.viewportSize().height + 1, "DSH Web App exceeds the viewport")
        await page.locator("#etsc-inspect").click()
        const details = page.locator("#etsc-details")
        for (const name of ["@etsc/core", "@deepseek-ai/dsh-agent-loop", "@deepseek-ai/dsh-workflow-ptc"]) {
          await details.filter({ hasText: name }).waitFor()
        }
        assert.deepEqual(await details.locator("#etsc-groups button").allTextContents(), [
          "standard",
          "chat",
          "ptc",
          "minimal",
          "cordis",
          "宿主"
        ])
        assert.equal(await details.locator("[aria-pressed=true]").textContent(), "standard")
        assert.match(await details.locator("#etsc-name").innerText(), /etscPing · Active/)
        instance ??= await details.locator("#etsc-instance").innerText()
        assert.equal(await details.locator("#etsc-instance").innerText(), instance)
        await details.locator("summary").click()
        await details.locator("pre").filter({ hasText: "Plugin.effect(Ping" }).waitFor()
        await details.locator("summary").click()
        await page.locator("#etsc-ping").click()
        await page.locator("#etsc-result").filter({ hasText: `pong #${count}` }).waitFor()
        await page.keyboard.press("Escape")
        await details.waitFor({ state: "hidden" })
      }
      if (demo) await inspectDemo(1)
      else assert.equal(await page.title(), "DeepSeek Harness")
      const send = async (text: string) => {
        await page.locator("[data-composer-input][contenteditable=\"true\"]").fill(text)
        await page.getByRole("button", { name: "Send message", exact: true }).click()
      }
      await send(prompt)
      if (native) {
        const selectEffort = async (label: string) => {
          await page.getByRole("button", { name: /^Select model, current/ }).click()
          await page.getByRole("menuitem", { name: /^Effort/ }).click()
          await page.getByRole("menuitemradio", { name: label, exact: true }).click()
          await page.getByRole("button", { name: new RegExp(`reasoning effort ${label}$`) }).waitFor()
        }
        await page.getByText(nativePrefix, { exact: true }).waitFor()
        finishNativeReply.resolve()
        const rendered = page.locator("p").filter({ hasText: nativePrefix + nativeTail })
        await rendered.waitFor()
        await page.reload()
        await rendered.waitFor()
        await selectEffort("Max")
        await send("Continue the native Web probe")
        await page.locator("p").filter({ hasText: continued }).waitFor()
        await selectEffort("Low")
        await send("Finish the native Web probe with low reasoning")
        await page.locator("p").filter({ hasText: lowReply }).waitFor()
        assert.deepEqual(nativeEfforts, ["high", "max", "low"])
        process.stdout.write(
          "Official Web App drove ETSC AgentLoop and sent Responses reasoning efforts high, max, and low.\n"
        )
      } else {
        await page.locator("p").filter({
          hasText: /The official Web App answered through ETSC\.|The Web shell tool failed\./
        })
          .waitFor()
        assert(
          toolResult !== undefined && toolResult.includes(marker),
          toolResult?.includes("PTY shell exited during startup")
            ? "PTY shell exited during startup"
            : "The shell marker did not reach the model in the Web tool result"
        )
        if (demo) {
          const { tools } = JSON.parse(toolResult)
          const names = tools.map((tool: { name: string }) => tool.name)
          assert(!names.includes("cua") && !names.includes("cua_run_code"), "Computer Use should be off by default")
          for (const name of [shell, "grep", "todo_write", "subagent", "workflow"]) {
            assert(names.includes(name), `DSH Standard did not expose ${name} to the model`)
          }
        }
        const renderedReply = page.locator("p").filter({ hasText: reply })
        await page.reload()
        await renderedReply.waitFor()
        if (demo) await inspectDemo(2)
        process.stdout.write(
          demo ?
            "ETSC native plugin verified across reload, with DSH Standard tools, shell result, reply, and history.\n" :
            "Official DSH Web App verified: authenticated chat, PTY tool result, model reply, and history after reload.\n"
        )
      }
    } finally {
      await browser.close()
    }
  } finally {
    if (child.exitCode === null) child.kill()
    await child.exited
  }
} finally {
  finishNativeReply.resolve()
  await server.stop(true)
  await rm(scratch, { recursive: true, force: true })
}
