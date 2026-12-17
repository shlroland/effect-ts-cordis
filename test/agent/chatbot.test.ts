import { expect, test } from "bun:test"
import { join } from "node:path"

async function run(entry: string, env: Record<string, string>, input: string, ...args: Array<string>) {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, entry), ...args], {
    env: { PATH: process.env.PATH, ...env },
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10000
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text()
  ])
  return { code, stdout, stderr }
}

test("the host can continue the same conversation after /exit or EOF", async () => {
  for (const input of ["one\ntwo\n/exit\nignored\n", "one\ntwo\n"]) {
    const result = await run("fixtures/local-chat.ts", {}, input, "--follow-up")
    expect(result).toEqual({ code: 0, stdout: "demo turn 1\ndemo turn 2\nHost> demo turn 3\n", stderr: "" })
  }
}, 25000)

test("a failed piped turn returns the error and leaves the agent available to the host", async () => {
  const result = await run("fixtures/local-chat.ts", {}, "one\nignored\n", "--fail-first", "--follow-up")
  expect(result).toEqual({ code: 1, stdout: "Host> demo turn 2\n", stderr: "Test provider unavailable\n" })
}, 15000)

test("the default CLI validates configuration before sending and uses the configured Responses gateway", async () => {
  const requests: Array<string> = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests.push(new URL(req.url).pathname)
      const response = { id: "r1", model: "deepseek-flash", created_at: 1 }
      const events = [
        { type: "response.created", response },
        { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "OK" },
        { type: "response.completed", response }
      ]
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" }
      })
    }
  })
  try {
    const entry = "../../examples/chatbot/Run.ts"
    const env = { DEEPSEEK_BASE_URL: server.url.origin + "/v1", DEEPSEEK_API_KEY: "offline-only" }
    const failed = await run(entry, { ...env, DEEPSEEK_API_KEY: "offline-only " }, "hello\n")
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain("DEEPSEEK_API_KEY")
    expect(failed.stderr).not.toContain("offline-only")
    expect(requests).toHaveLength(0)
    expect(await run(entry, env, "hello\n")).toEqual({ code: 0, stdout: "OK\n", stderr: "" })
    expect(requests).toEqual(["/v1/responses"])
  } finally {
    await server.stop(true)
  }
}, 25000)
