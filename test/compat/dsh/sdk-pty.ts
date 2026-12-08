import { Cordis } from "@etsc/core"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import type { Readable } from "node:stream"
import { pathToFileURL } from "node:url"

interface TerminalProcess {
  readonly pid: number
  readonly output: Readable
  readonly done: Promise<{ readonly exitCode: number | null; readonly signal: string | null }>
  write(data: string): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  inspectForeground(): Promise<{ readonly processGroupId: number } | undefined>
  signalForeground(signal: "SIGINT"): Promise<number>
}

async function observe<A>(probe: () => A | undefined | Promise<A | undefined>, failure: string): Promise<A> {
  const until = Date.now() + 5000
  do {
    const result = await probe()
    if (result !== undefined) return result
    await Bun.sleep(20)
  } while (Date.now() < until)
  throw new Error(failure)
}

const [anchor] = process.argv.slice(2)
assert(anchor, "Usage: bun test/compat/dsh/sdk-pty.ts <installation/package.json>")
assert.equal(process.platform, "darwin", "The SDK Minimal Bun PTY patch targets macOS")
const minimal = createRequire(resolve(anchor)).resolve("@deepseek-ai/dsh-sdk-minimal/package.json")
const subprocess = createRequire(minimal).resolve("@deepseek-ai/dsh-subprocess-local")
const component = (await import(pathToFileURL(subprocess).href)).default
const ctx = new Cordis.Context()
let ownedPids: ReadonlyArray<number> = []
try {
  await ctx.plugin(component)
  const runtime = ctx.get("subprocess")
  assert(typeof runtime === "object" && runtime !== null && "spawnTerminal" in runtime)
  assert(typeof runtime.spawnTerminal === "function")
  const spawnTerminal = runtime.spawnTerminal.bind(runtime)
  const spawn = async (args: ReadonlyArray<string>): Promise<TerminalProcess> =>
    spawnTerminal({
      argv: ["/bin/bash", "--noprofile", "--norc", ...args],
      cwd: tmpdir(),
      env: { PS1: "pty> ", BASH_SILENCE_DEPRECATION_WARNING: "1" },
      rows: 24,
      cols: 80,
      terminalType: "dumb",
      graceMs: 500
    })

  const shell = await spawn(["-i"])
  ownedPids = [shell.pid]
  let output = ""
  shell.output.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk
  })
  const line = (expected: RegExp) =>
    observe(
      () => expected.exec(output.replaceAll("\r", "")) ?? undefined,
      `Missing PTY output ${expected}: ${output}`
    )
  await shell.write("set +H; export ETSC_PTY_PROBE=retained; printf '%s%s\\n' pty- ready\n")
  await line(/^pty-ready$/m)

  await shell.resize(100, 32)
  await shell.write("printf '%s%s\\n' state- \"$ETSC_PTY_PROBE\"; stty size; sleep 60\n")
  await line(/^state-retained$/m)
  await line(/^32 100$/m)
  const foreground = await observe(async () => {
    const group = await shell.inspectForeground()
    if (group === undefined || group.processGroupId === shell.pid) return undefined
    const child = Bun.spawnSync(["/bin/ps", "-o", "comm=", "-p", String(group.processGroupId)])
    return /(?:^|\/)sleep$/.test(child.stdout.toString().trim()) ? group.processGroupId : undefined
  }, "The foreground sleep did not take control of the PTY")
  const beforeInterrupt = output.length
  assert.equal(await shell.signalForeground("SIGINT"), foreground)
  await observe(
    () => output.slice(beforeInterrupt).endsWith("pty> ") ? true : undefined,
    "The Bash prompt did not return after SIGINT"
  )

  await shell.write("sleep 60 >/dev/null 2>&1 & printf 'background-%s-%s\\n' \"$!\" \"$ETSC_PTY_PROBE\"\n")
  const background = Number((await line(/^background-(\d+)-retained$/m))[1])
  assert(Number.isSafeInteger(background) && background > 1)
  process.kill(background, 0)
  ownedPids = [shell.pid, background]

  const short = await spawn(["-c", "printf 'last bytes'; exit 7"])
  const chunks: Array<string> = []
  for await (const chunk of short.output.setEncoding("utf8")) chunks.push(String(chunk))
  assert.equal(chunks.join(""), "last bytes")
  assert.deepEqual(await short.done, { exitCode: 7, signal: null })

  const noisy = await spawn(["-c", "exec /usr/bin/yes overflow"])
  await assert.rejects(noisy.done, /Bun PTY exceeded the unread output limit/)
  assert.throws(() => process.kill(noisy.pid, 0), { code: "ESRCH" })
} finally {
  await ctx.fiber.dispose()
}

for (const pid of ownedPids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
process.stdout.write(
  "Bun PTY retained shell state and tail output, routed SIGINT, bounded unread output, and reaped the owned processes\n"
)
