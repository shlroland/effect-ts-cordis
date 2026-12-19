import { Effect, type FileSystem } from "effect"

const LF = 10

export function captureShellOutput(
  fs: FileSystem.FileSystem,
  directory: string,
  maxBytes: number,
  maxLines: number,
  sharesHostPaths = true
) {
  // Keep the preceding byte so the preview can distinguish a line boundary from a partial line.
  const limit = maxBytes + 1
  let buffer = new Uint8Array(Math.min(limit, 4096))
  let cursor = 0
  let size = 0
  let newlines = 0
  let truncated = false
  let fullOutput: { path: string; file: FileSystem.File } | undefined
  let fullOutputError: string | undefined

  const spool = Effect.fnUntraced(
    function*(chunk: Uint8Array) {
      if (fullOutput === undefined) {
        const path = yield* fs.makeTempFile({ directory, suffix: ".log" })
        const file = yield* fs.open(path, { flag: "w" })
        yield* file.writeAll(buffer.subarray(0, size))
        fullOutput = { path, file }
      }
      yield* fullOutput.file.writeAll(chunk)
    },
    Effect.catch((error) =>
      Effect.sync(() => {
        fullOutputError = error.message
      })
    )
  )

  const collect = Effect.fnUntraced(function*(chunk: Uint8Array) {
    if (chunk.byteLength === 0) return
    if (!truncated) {
      for (const byte of chunk) if (byte === LF) newlines++
      truncated = size + chunk.byteLength > maxBytes || newlines + Number(chunk.at(-1) !== LF) > maxLines
    }
    if (truncated && fullOutputError === undefined) yield* spool(chunk)

    const required = Math.min(limit, size + chunk.byteLength)
    if (required > buffer.byteLength) {
      const grown = new Uint8Array(Math.min(limit, Math.max(required, buffer.byteLength * 2)))
      grown.set(buffer.subarray(0, size))
      buffer = grown
      cursor = size
    }
    if (chunk.byteLength >= buffer.byteLength) {
      buffer.set(chunk.subarray(chunk.byteLength - buffer.byteLength))
      cursor = 0
      size = buffer.byteLength
    } else {
      const first = Math.min(chunk.byteLength, buffer.byteLength - cursor)
      buffer.set(chunk.subarray(0, first), cursor)
      buffer.set(chunk.subarray(first), 0)
      cursor = (cursor + chunk.byteLength) % buffer.byteLength
      size = Math.min(size + chunk.byteLength, buffer.byteLength)
    }
  }, Effect.uninterruptible)

  const result = (finished: boolean) => {
    const offset = (cursor + buffer.byteLength - size) % buffer.byteLength
    const first = Math.min(size, buffer.byteLength - offset)
    const bytes = new Uint8Array(size)
    bytes.set(buffer.subarray(offset, offset + first))
    bytes.set(buffer.subarray(0, size - first), first)

    let start = Math.max(0, size - maxBytes)
    if (start > 0 && bytes[start - 1] !== LF) {
      const next = bytes.indexOf(LF, start)
      if (next !== -1 && next + 1 < size) start = next + 1
    }
    let lines = 0
    for (let index = size - (bytes.at(-1) === LF ? 2 : 1); index >= start; index--) {
      if (bytes[index] === LF && ++lines === maxLines) {
        start = index + 1
        break
      }
    }
    if (start > 0) {
      while (start < size && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++
    }

    return {
      output: new TextDecoder("utf-8").decode(bytes.subarray(start), { stream: !finished }),
      truncated,
      ...(!sharesHostPaths ? {} : fullOutputError !== undefined
        ? { fullOutputError }
        : fullOutput === undefined
        ? {}
        : { fullOutputPath: fullOutput.path })
    }
  }

  return { collect, result }
}
