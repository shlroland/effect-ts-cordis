import { Model, type SessionEvent, toPrompt } from "@etsc/agent-runtime"
import { App } from "@etsc/core"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Prompt } from "effect/ai"
import { candidates, previewResult } from "../../packages/context-compaction/src/ToolResultPruning.ts"

test("previews retain both ends, UTF-8 boundaries and the session recovery hint", () => {
  const text = "开头" + "中🌱".repeat(10000) + "结尾"
  for (let limit = 100; limit < 115; limit++) {
    const preview = previewResult("read", text, limit)
    if (typeof preview !== "string") throw new Error("Missing preview")
    expect(preview).toMatch(/^开头.*\n.*retained in session.*\n.*结尾$/)
    expect(preview).not.toContain("�")
    expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(limit)
    expect(previewResult("read", text, limit)).toBe(preview)
    expect(previewResult("read", preview, limit)).toBeUndefined()
  }
  expect(previewResult("read", "small", 128)).toBeUndefined()
  expect(previewResult("read", text, 32)).toBeUndefined()
})

test("only successful shell output is shortened and its metadata survives", () => {
  const shell = Object.freeze({
    status: "exited",
    exitCode: 0,
    output: "a".repeat(2048),
    truncated: true,
    fullOutputPath: "/tmp/log"
  })
  const preview = previewResult("shell", shell, 256)
  expect(preview).toEqual({ ...shell, output: expect.stringContaining("omitted") })
  expect(previewResult("shell", { ...shell, exitCode: 1 }, 256)).toBeUndefined()
  expect(previewResult("shell", { ...shell, status: "timed-out" }, 256)).toBeUndefined()
  expect(previewResult("shell", { output: shell.output }, 256)).toBeUndefined()
  expect(previewResult("other", shell, 256)).toBeUndefined()
})

function group(...sizes: Array<number>): Array<SessionEvent> {
  const calls = sizes.map((_, index) => ({ name: "sample", id: String(index), input: {} }))
  return [
    { kind: "assistant", calls, text: "" },
    ...calls.map(({ name, id }, index): SessionEvent => ({
      kind: "tool-result",
      id,
      name,
      result: sizes[index]! < 0 ?
        { kind: "failure", message: "failed" } :
        { kind: "success", value: "x".repeat(sizes[index]!) }
    })).reverse()
  ]
}

test("selection checks pairing and positions, prioritizes older groups then larger results and protects the latest group", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(tokenMeterPlugin())
    const meter = yield* app.registry.get(TokenMeter)
    const prompt = toPrompt([...group(100, 400, -1), ...group(900), ...group(1000, 2000)])
    const report = yield* meter.breakdown({ prompt, model: Model.make({ providerId: "test", id: "test" }) })
    const selected = candidates(prompt, report.items)
    expect(selected.map(({ part, messageIndex }) => [messageIndex, part.id])).toEqual([[1, "1"], [1, "0"], [3, "0"]])
    const orphaned = Prompt.fromMessages(prompt.content.slice(1))
    const other = yield* meter.breakdown({ prompt: orphaned, model: Model.make({ providerId: "test", id: "test" }) })
    expect(candidates(orphaned, other.items).map(({ messageIndex }) => messageIndex)).toEqual([2])
    expect(candidates(orphaned, report.items)).toEqual([])
  }))))
