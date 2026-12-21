import { Plugin } from "@etsc/core"
import { Effect, Option, Result, Schema, Scope, Semaphore } from "effect"
import {
  decodeSessionEvent,
  nativeEventRecord,
  type Session,
  SessionError,
  sessionError,
  type SessionEvent,
  SessionManager,
  type SessionRecord,
  sessionView,
  type TurnId
} from "../Session.ts"

const decodeDshTurn = Schema.decodeUnknownResult(Schema.Struct({ turn: Schema.Int }))

function latestSettledTurn(
  records: ReadonlyArray<SessionRecord<unknown>>
): Result.Result<{ readonly id: TurnId | number; readonly seq: number } | undefined, SessionError> {
  let ended: TurnId | number | undefined
  let settled: { readonly id: TurnId | number; readonly seq: number } | undefined
  const checked = new Set<"number" | "string">()
  for (const record of records.toReversed()) {
    let id: TurnId | number
    let starts: boolean
    if (record.type === nativeEventRecord) {
      const decoded = decodeSessionEvent(record.data)
      if (Result.isFailure(decoded)) return Result.fail(sessionError(decoded.failure))
      const event = decoded.success
      if (event.kind !== "turn-started" && event.kind !== "turn-ended") continue
      id = event.turnId
      starts = event.kind === "turn-started"
    } else if (record.type === "turn/start" || record.type === "turn/end") {
      const decoded = decodeDshTurn(record.data)
      if (Result.isFailure(decoded)) return Result.fail(sessionError(decoded.failure))
      id = decoded.success.turn
      starts = record.type === "turn/start"
    } else continue

    // A mixed-runtime fork must also have a closed prefix on both loops.
    if (settled !== undefined) {
      const source = typeof id === "number" ? "number" : "string"
      if (checked.has(source)) continue
      if (starts) return Result.succeed(undefined)
      checked.add(source)
      if (checked.size === 2) break
      continue
    }
    if (starts) {
      if (ended !== id) break
      settled = { id, seq: record.seq }
    } else {
      if (ended !== undefined) break
      ended = id
    }
  }
  return Result.succeed(settled)
}

export interface DshSession {
  readonly id: string
  readonly snapshotEvents: () => ReadonlyArray<SessionRecord<unknown>>
  /** DSH overloads append on its event map and validates the event at runtime. */
  readonly append: (...args: Array<never>) => unknown
}

interface DshSessionStore {
  readonly prepare: () => DshSession
  readonly enter: (session: DshSession) => () => void
  readonly announce: (session: DshSession) => void
  readonly get: (id: string) => DshSession | undefined
  readonly list: () => ReadonlyArray<DshSession>
}

const DshSessionData = Plugin.service("sessionData")<unknown>()
const DshSessionStore = Plugin.service("sessions")<DshSessionStore>()
const decodeDshRecordData = Schema.decodeUnknownSync(Schema.Json)

export interface DshSessionsOptions {
  /** Require sessionData on the plugin graph when the adapter needs the provider to construct sessions. */
  readonly prepareSession?: (store: DshSessionStore, sessionData?: unknown) => DshSession
  readonly appendNativeRecord: (session: DshSession, type: typeof nativeEventRecord, event: SessionEvent) => void
  readonly createUserMessage: (text: string) => Schema.Json
  /** Prepare an unpublished DSH session seeded with records whose seq is strictly below beforeSeq. */
  readonly prepareFork?: (
    store: DshSessionStore,
    source: DshSession,
    beforeSeq: number,
    sessionData?: unknown
  ) => DshSession
}

export function cordisSessions(options: DshSessionsOptions) {
  return Plugin.effect(SessionManager, function*() {
    const store = yield* DshSessionStore
    const sessionData = Option.getOrUndefined(yield* Effect.serviceOption(DshSessionData))
    const scope = yield* Effect.scope
    const views = new WeakMap<DshSession, Session>()
    const { prepareFork } = options
    function view(session: DshSession): Session {
      const cached = views.get(session)
      if (cached !== undefined) return cached
      const turns = Semaphore.makeUnsafe(1)
      const appendEvent: Session["appendEvent"] = (type, data, intent) =>
        Effect.try({
          try: () => {
            Reflect.apply(session.append, session, [type, data, intent])
          },
          catch: sessionError
        })
      const records = Effect.try({
        try: () =>
          structuredClone(session.snapshotEvents()).map((record): SessionRecord => ({
            ...record,
            data: decodeDshRecordData(record.data)
          })),
        catch: sessionError
      })
      const opened = sessionView({
        id: session.id,
        records,
        currentRecords: records,
        historyState: Effect.fail(new SessionError({ message: "DSH session history segments are unavailable" })),
        revertBefore: () => Effect.fail(new SessionError({ message: "DSH session revert requires a fork" })),
        ...(prepareFork === undefined ? {} : {
          forkBefore: Effect.fnUntraced(function*(turnStartSeq: number) {
            const result = yield* turns.withPermitsIfAvailable(1)(
              openSession(() => {
                if (store.get(session.id) !== session) throw new Error(`Session ${session.id} is no longer live`)
                const settled = latestSettledTurn(session.snapshotEvents())
                if (Result.isFailure(settled)) throw settled.failure
                const turn = settled.success
                if (turn === undefined || turn.seq !== turnStartSeq) {
                  throw new Error(`Record ${turnStartSeq} does not start the latest settled turn`)
                }
                return prepareFork(store, session, turn.seq, sessionData)
              })
            )
            if (result._tag === "None") return yield* new SessionError({ message: "Session has an active turn" })
            return result.value
          })
        }),
        turns,
        appendEvent,
        append: (event) =>
          Effect.try({
            try: () => {
              if (event.kind === "user") {
                Reflect.apply(session.append, session, [
                  "user/message",
                  options.createUserMessage(event.text),
                  { surfaceOp: "append" }
                ])
              } else options.appendNativeRecord(session, nativeEventRecord, event)
            },
            catch: sessionError
          })
      })
      views.set(session, opened)
      return opened
    }
    const openSession = (prepare: () => DshSession) =>
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            const session = prepare()
            const detach = store.enter(session)
            try {
              store.announce(session)
            } catch (cause) {
              detach()
              throw cause
            }
            return { session: view(session), detach }
          },
          catch: sessionError
        }),
        ({ detach }) => Effect.sync(detach)
      ).pipe(Effect.map(({ session }) => session), Scope.provide(scope))
    return {
      create: openSession(() =>
        options.prepareSession === undefined ? store.prepare() : options.prepareSession(store, sessionData)
      ),
      resume: (id) =>
        Effect.try({
          try: () => {
            const session = store.get(id)
            if (session === undefined) throw new SessionError({ message: `DSH Session ${id} is not active` })
            return view(session)
          },
          catch: sessionError
        }),
      get: (id) =>
        Effect.try({
          try: () => {
            const session = store.get(id)
            return session === undefined ? undefined : view(session)
          },
          catch: sessionError
        }),
      list: Effect.try({ try: () => store.list().map(view), catch: sessionError })
    }
  }).pipe(Plugin.requires(DshSessionStore))
}
