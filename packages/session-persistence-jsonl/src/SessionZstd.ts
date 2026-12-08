import { SessionPersistenceError } from "@etsc/session-persistence"
import { Effect } from "effect"
import { constants, zstdCompress, zstdDecompress } from "node:zlib"

const magic = 0xfd2fb528

export const compressFrame = (data: Uint8Array) =>
  Effect.callback<Buffer, SessionPersistenceError>((resume) => {
    zstdCompress(data, { params: { [constants.ZSTD_c_checksumFlag]: 1 } }, (error, result) => {
      resume(error ? Effect.fail(new SessionPersistenceError({ message: error.message })) : Effect.succeed(result))
    })
  })

export const decompressFrame = (data: Uint8Array) =>
  Effect.callback<Buffer, SessionPersistenceError>((resume) => {
    zstdDecompress(data, (error, result) => {
      resume(error ? Effect.fail(new SessionPersistenceError({ message: error.message })) : Effect.succeed(result))
    })
  })

/** Locate a complete checksummed frame. EOF inside a frame leaves a recoverable tail. */
export function frameEnd(bytes: Buffer, start: number): number | undefined {
  const corrupt = () => new SessionPersistenceError({ message: `Invalid Zstandard frame at byte ${start}` })
  if (bytes.length - start < 4) return undefined
  if (bytes.readUInt32LE(start) !== magic) throw corrupt()
  const descriptor = bytes[start + 4]
  if (descriptor === undefined) return undefined
  if ((descriptor & 0x18) !== 0 || (descriptor & 0x04) === 0) throw corrupt()

  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const dictionaryFlag = descriptor & 3
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
  const contentSizeBytes = contentSizeFlag === 0 ? Number(singleSegment) : 1 << contentSizeFlag
  let offset = start + 5 + Number(!singleSegment) + dictionaryBytes + contentSizeBytes
  while (bytes.length - offset >= 3) {
    const block = bytes.readUIntLE(offset, 3)
    const type = (block >>> 1) & 3
    if (type === 3) throw corrupt()
    offset += 3 + (type === 1 ? 1 : block >>> 3)
    if ((block & 1) !== 0) return offset + 4 <= bytes.length ? offset + 4 : undefined
  }
  return undefined
}
