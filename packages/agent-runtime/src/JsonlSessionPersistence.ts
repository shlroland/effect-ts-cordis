import { Plugin } from "@etsc/core"
import { Effect, FileSystem, Path, Schema } from "effect"
import {
  makeSessionLog,
  makeWriterClaims,
  SessionId,
  SessionLogEntry,
  SessionLogHeader,
  SessionPersistence,
  SessionPersistenceError
} from "./SessionPersistence.ts"
import { compressFrame, decompressFrame, frameEnd } from "./SessionZstd.ts"

export const JsonlSessionPersistenceConfig = Schema.Struct({
  root: Schema.NonEmptyString,
  compression: Schema.optionalKey(Schema.Literals(["none", "zstd"]))
})
export type JsonlSessionPersistenceConfig = typeof JsonlSessionPersistenceConfig.Type

const HeaderLine = Schema.fromJsonString(SessionLogHeader)
const BatchLine = Schema.fromJsonString(Schema.Array(SessionLogEntry))
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })
const persistenceError = (cause: unknown) =>
  cause instanceof SessionPersistenceError
    ? cause
    : new SessionPersistenceError({ message: cause instanceof Error ? cause.message : String(cause) })

const decodeLog = Effect.fnUntraced(function*(bytes: Buffer, compressed: boolean, id: SessionId) {
  let offset = 0
  let header: SessionLogHeader | undefined
  const entries: Array<SessionLogEntry> = []
  while (offset < bytes.length) {
    const end = compressed
      ? yield* Effect.try({ try: () => frameEnd(bytes, offset), catch: persistenceError })
      : bytes.indexOf(0x0a, offset) + 1
    if (!end) break
    const chunk = bytes.subarray(offset, end)
    const data = compressed ? yield* decompressFrame(chunk) : chunk
    const line = yield* Effect.try({ try: () => decoder.decode(data), catch: persistenceError })
    if (!line.endsWith("\n") || line.indexOf("\n") !== line.length - 1) {
      return yield* new SessionPersistenceError({ message: `Invalid session log row at byte ${offset}` })
    }
    if (header === undefined) {
      header = yield* Schema.decodeUnknownEffect(HeaderLine)(line).pipe(Effect.mapError(persistenceError))
    } else {
      const batch = yield* Schema.decodeUnknownEffect(BatchLine)(line).pipe(Effect.mapError(persistenceError))
      for (const entry of batch) entries.push(entry)
    }
    offset = end
  }
  if (header?.id !== id) return yield* new SessionPersistenceError({ message: `Invalid session header for ${id}` })
  return { header, entries, offset, needsRepair: offset !== bytes.length }
})

export const makeJsonlSessionPersistence = Effect.fnUntraced(function*(config: JsonlSessionPersistenceConfig) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(config.root)
  const claim = makeWriterClaims()
  const compressed = config.compression !== "none"
  const logPath = (id: SessionId) => path.join(root, `${id}.jsonl${compressed ? ".zstd" : ""}`)
  const encode = (value: SessionLogHeader | ReadonlyArray<SessionLogEntry>) => {
    const line = encoder.encode(`${JSON.stringify(value)}\n`)
    return compressed ? compressFrame(line) : Effect.succeed(line)
  }
  const syncDirectory = (dir: string) => Effect.scoped(Effect.flatMap(fs.open(dir, { flag: "r" }), (file) => file.sync))
  const ensureRoot = Effect.gen(function*() {
    // Sync newly created directory entries before publishing a session log.
    const missing: Array<string> = []
    let dir = root
    while (!(yield* fs.exists(dir))) {
      missing.push(dir)
      dir = path.dirname(dir)
    }
    yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 })
    for (const child of missing.reverse()) yield* syncDirectory(path.dirname(child))
  })
  const openLog = Effect.fnUntraced(function*(id: SessionId) {
    const filename = logPath(id)
    const file = yield* fs.open(filename, { flag: "r+", noFollow: true })
    const { type } = yield* file.stat
    if (type !== "File") return yield* new SessionPersistenceError({ message: `Invalid session file ${filename}` })
    const chunks: Array<Uint8Array> = []
    while (true) {
      const chunk = yield* file.readAlloc(64 * 1024)
      if (chunk._tag === "None") break
      chunks.push(chunk.value)
    }
    const decoded = yield* decodeLog(Buffer.concat(chunks), compressed, id)
    if (decoded.needsRepair) {
      yield* file.truncate(decoded.offset)
      yield* file.sync
    }
    yield* file.seek(BigInt(decoded.offset), "start")
    let offset = decoded.offset
    let rollbackError: SessionPersistenceError | undefined
    const write = Effect.fnUntraced(function*(batch: ReadonlyArray<SessionLogEntry>) {
      if (rollbackError !== undefined) return yield* rollbackError
      const data = yield* encode(batch)
      yield* file.writeAll(data).pipe(
        Effect.andThen(file.sync),
        Effect.onError(() =>
          file.truncate(offset).pipe(
            Effect.andThen(file.sync),
            Effect.andThen(file.seek(BigInt(offset), "start")),
            Effect.catch((error) =>
              Effect.sync(() => {
                rollbackError = persistenceError(error)
              })
            )
          )
        ),
        Effect.mapError(persistenceError)
      )
      offset += data.byteLength
    })
    return yield* makeSessionLog({
      ...decoded,
      write,
      sync: Effect.suspend(() => rollbackError ?? file.sync.pipe(Effect.mapError(persistenceError)))
    })
  }, Effect.mapError(persistenceError))
  const publishHeader = Effect.fnUntraced(
    function*(header: SessionLogHeader) {
      yield* ensureRoot
      const staging = yield* fs.makeTempFileScoped({ directory: root, prefix: ".session-" })
      const file = yield* fs.open(staging, { flag: "w" })
      yield* fs.chmod(staging, 0o600)
      yield* file.writeAll(yield* encode(header))
      yield* file.sync
      yield* fs.link(staging, logPath(header.id))
      yield* syncDirectory(root)
    },
    Effect.scoped,
    Effect.mapError(persistenceError)
  )
  return SessionPersistence.of({
    create: (input) =>
      Schema.decodeUnknownEffect(SessionLogHeader)(input).pipe(
        Effect.mapError(persistenceError),
        Effect.flatMap((header) => claim(header.id, publishHeader(header).pipe(Effect.andThen(openLog(header.id)))))
      ),
    open: (id) =>
      Schema.decodeUnknownEffect(SessionId)(id).pipe(
        Effect.mapError(persistenceError),
        Effect.flatMap((id) => claim(id, openLog(id)))
      ),
    list: Effect.gen(function*() {
      if (!(yield* fs.exists(root))) return []
      const suffix = compressed ? ".jsonl.zstd" : ".jsonl"
      const names = yield* fs.readDirectory(root)
      return names.filter((name) => name.endsWith(suffix)).flatMap((name) => {
        const id = Schema.decodeUnknownOption(SessionId)(name.slice(0, -suffix.length))
        return id._tag === "Some" ? [id.value] : []
      }).sort()
    }).pipe(Effect.mapError(persistenceError))
  })
})

export const jsonlSessionPersistencePlugin = (config: JsonlSessionPersistenceConfig) =>
  Plugin.effect(SessionPersistence, function*() {
    return yield* makeJsonlSessionPersistence(config)
  })
