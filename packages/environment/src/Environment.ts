import { Plugin } from "@etsc/core"
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  type FileSystem,
  type Path,
  type PlatformError,
  Schema,
  Scope,
  type Stream
} from "effect"

export class EnvironmentError extends Schema.TaggedError<EnvironmentError>()("EnvironmentError", {
  reason: Schema.Literals(["Unavailable", "Unsupported", "UnknownOutcome", "Conflict", "InvalidTarget"]),
  message: Schema.String,
  operationId: Schema.optional(Schema.String)
}) {}

export type OperationError = EnvironmentError | PlatformError.PlatformError
export const operationErrorMessage = (error: OperationError) =>
  error._tag === "EnvironmentError" && error.reason === "UnknownOutcome"
    ? `Operation outcome is unknown. ${error.message}`
    : error.message

export type Metadata = Pick<FileSystem.File.Info, "type" | "size" | "mode">

export interface Reader {
  readonly stat: Effect.Effect<Metadata, OperationError>
  readonly read: (buffer: Uint8Array) => Effect.Effect<number, OperationError>
}

export interface Replacement {
  readonly path: string
  readonly bytes: Uint8Array
  /** An edit must fail if the target no longer contains these bytes. Omit for an unconditional write. */
  readonly expected?: Uint8Array
}

export interface WorkspaceAccess {
  readonly realPath: (path: string) => Effect.Effect<string, OperationError>
  readonly lstat: (path: string) => Effect.Effect<Metadata, OperationError>
  readonly snapshot: (path: string) => Effect.Effect<Uint8Array, OperationError>
  readonly commit: (change: Replacement) => Effect.Effect<void, OperationError>
}

export interface Files {
  readonly workspace?: WorkspaceAccess
  readonly stat: (path: string) => Effect.Effect<Metadata, OperationError>
  readonly open: (path: string) => Effect.Effect<Reader, OperationError, Scope.Scope>
  /** Opens a file for reading and rejects a symbolic link at the final component. */
  readonly openNoFollow?: Files["open"]
  /** Returns bare child names and their entry types, without following symbolic links. */
  readonly readDirectoryEntries?: (
    path: string
  ) => Effect.Effect<ReadonlyArray<FileSystem.DirectoryEntry>, OperationError>
}

export type OutputMode = "merged" | "split"
export interface Command {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly output: OutputMode
}

type Bytes = Stream.Stream<Uint8Array, OperationError>
export type ProcessOutput =
  | { readonly mode: "merged"; readonly all: Bytes }
  | { readonly mode: "split"; readonly stdout: Bytes; readonly stderr: Bytes }

export interface Process {
  readonly output: ProcessOutput
  readonly exitCode: Effect.Effect<number, OperationError>
  readonly cancel: Effect.Effect<void, OperationError>
}

export interface Driver {
  readonly sharesHostPaths?: boolean
  readonly path: Path.Path
  readonly files: Files
  readonly spawner?: {
    readonly modes: ReadonlyArray<OutputMode>
    readonly spawn: (command: Command, operationId: string) => Effect.Effect<Process, OperationError, Scope.Scope>
  }
}

export interface Provider {
  readonly acquire: (id: string) => Effect.Effect<Driver, EnvironmentError, Scope.Scope>
}

export interface Binding {
  readonly id: string
  readonly bindingId: string
  readonly sharesHostPaths?: boolean
  readonly path: Path.Path
  readonly files: Files
  readonly modes: ReadonlyArray<OutputMode>
  /** Completes when the owner begins closing the binding. */
  readonly awaitClosed: Effect.Effect<void>
  readonly spawn: (
    command: Command
  ) => Effect.Effect<Process & { readonly operationId: string }, OperationError, Scope.Scope>
}

export const EnvironmentProvider = Plugin.service("@etsc/environment/EnvironmentProvider")<Provider>()
export const Environment = Plugin.service("@etsc/environment/Environment")<Binding>()

const unsupported = (mode: OutputMode) =>
  new EnvironmentError({ reason: "Unsupported", message: `Environment does not support ${mode} output` })

export const bind = Effect.fn("Environment.bind")(function*(
  provider: Provider,
  id: string,
  required: ReadonlyArray<OutputMode> = []
): Effect.fn.Return<Binding, EnvironmentError, Scope.Scope> {
  const lifetime = yield* Scope.fork(yield* Effect.scope)
  const acquire = Effect.gen(function*() {
    const driver = yield* provider.acquire(id)
    const modes = driver.spawner?.modes ?? []
    for (const mode of required) {
      if (!modes.includes(mode)) return yield* unsupported(mode)
    }

    const operations = yield* Scope.fork(lifetime)
    const closed = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined))
    const check = Deferred.isDone(closed).pipe(
      Effect.flatMap((done) =>
        done
          ? Effect.fail(new EnvironmentError({ reason: "Unavailable", message: "Environment binding closed" }))
          : Effect.void
      )
    )

    const run = <A>(task: () => Effect.Effect<A, OperationError>) =>
      Effect.gen(function*() {
        yield* check
        const fiber = yield* Effect.forkIn(Effect.suspend(task), operations, { startImmediately: true })
        return yield* Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))
      })

    // Either the caller or the binding may end first.
    const scoped = <A>(start: () => Effect.Effect<A, OperationError, Scope.Scope>) =>
      Effect.gen(function*() {
        const operation = yield* Effect.acquireRelease(Scope.fork(operations), Scope.close)
        return yield* run(() => Scope.provide(start(), operation)).pipe(
          Effect.onError((cause) => Scope.close(operation, Exit.failCause(cause)))
        )
      })

    const { files: driverFiles } = driver
    const { workspace: access, openNoFollow, readDirectoryEntries } = driverFiles
    const workspace: WorkspaceAccess | undefined = access && {
      realPath: (path) => run(() => access.realPath(path)),
      lstat: (path) => run(() => access.lstat(path)),
      snapshot: (path) => run(() => access.snapshot(path)),
      commit: (change) => run(() => access.commit(change))
    }
    const files: Files = {
      ...(workspace ? { workspace } : {}),
      stat: (path) => run(() => driverFiles.stat(path)),
      open: (path) => scoped(() => driverFiles.open(path)),
      ...(openNoFollow ? { openNoFollow: (path) => scoped(() => openNoFollow(path)) } : {}),
      ...(readDirectoryEntries ? { readDirectoryEntries: (path) => run(() => readDirectoryEntries(path)) } : {})
    }

    const spawn: Binding["spawn"] = (command) =>
      scoped(() => {
        const spawner = driver.spawner
        if (!spawner?.modes.includes(command.output)) return Effect.fail(unsupported(command.output))
        const operationId = crypto.randomUUID()
        return spawner.spawn(command, operationId).pipe(Effect.flatMap((child) =>
          Effect.map(
            Effect.cached(child.cancel),
            (cancel) => ({ output: child.output, exitCode: child.exitCode, cancel, operationId })
          )
        ))
      })
    return {
      id,
      bindingId: crypto.randomUUID(),
      sharesHostPaths: driver.sharesHostPaths === true,
      path: driver.path,
      files,
      modes,
      awaitClosed: Deferred.await(closed),
      spawn
    }
  })
  return yield* acquire.pipe(
    Scope.provide(lifetime),
    Effect.onError((cause) => Scope.close(lifetime, Exit.failCause(cause)))
  )
})
