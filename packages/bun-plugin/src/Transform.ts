import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from "node:worker_threads"

export interface AnalysisRequest {
  readonly file: string
  readonly source: string
  readonly ready: Int32Array<SharedArrayBuffer>
  readonly reply: MessagePort
}

export type AnalysisResult =
  | { readonly edits: Array<{ at: number; insert: string }> }
  | { readonly error: string }

// Bun's synchronous require() cannot await the TS 7 client. Share one worker
// across builds, but give each request its own port so late replies cannot leak.
let worker: Worker | undefined

function startWorker() {
  // A missing peer would otherwise fail during worker startup while the caller is blocked.
  try {
    require.resolve("typescript/async")
  } catch (cause) {
    throw new Error("@etsc/bun-plugin: Install typescript@7.1.2 to enable dependency inference.", { cause })
  }
  const current = new Worker(new URL("./Analyze.ts", import.meta.url))
  current.unref()
  const reset = () => {
    if (worker === current) worker = undefined
  }
  current.once("exit", reset)
  current.once("error", reset)
  return current
}

export function transform(file: string, source: string) {
  const current = worker ??= startWorker()
  const ready = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const { port1, port2 } = new MessageChannel()
  let result: AnalysisResult
  try {
    current.postMessage({ file, source, ready, reply: port2 } satisfies AnalysisRequest, [port2])
    if (Atomics.wait(ready, 0, 0, 30_000) === "timed-out") {
      throw new Error(`@etsc/bun-plugin: TypeScript analysis timed out for ${file}`)
    }
    const response = receiveMessageOnPort(port1)
    if (!response) throw new Error(`@etsc/bun-plugin: Missing TypeScript response for ${file}`)
    result = response.message
  } catch (error) {
    worker = undefined
    void current.terminate()
    throw error
  } finally {
    port1.close()
  }
  if ("error" in result) throw new Error(result.error)
  let text = source
  for (const { at, insert } of result.edits.sort((a, b) => b.at - a.at)) {
    text = text.slice(0, at) + insert + text.slice(at)
  }
  return text
}
