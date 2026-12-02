/**
 * Shared pieces of the profile parity tests: a bundle on disk, the scenario step runner, and the matcher. The DSH spec
 * files cannot import this module, since they run inside the DSH checkout, so each of them keeps its own copy.
 */
import { Effect, Schema } from "effect"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export type Expectation = {
  readonly name: string
  readonly events: ReadonlyArray<string>
  readonly services: Record<string, string | null>
}

export type Observed = { readonly events: ReadonlyArray<string>; readonly services: Record<string, string | null> }

export type Steps = Record<
  string,
  { readonly events: ReadonlyArray<string>; readonly services: Record<string, string | null>; readonly ms: number }
>

export class StepError extends Schema.TaggedError<StepError>()("StepError", { message: Schema.String }) {}

export const TIMEOUT_MS = 5000

/** The bundle entry: a DSH `apply` that traces its start and stop and provides `config.key`. */
export const TEMPLATE = new URL("./fixtures/pr2-bundle.tpl", import.meta.url).pathname

/** A component that reads its injected `foo` config. Its bundle patch is empty, so `cordis.yml` decides the entry. */
export const CONSUMER_TEMPLATE = new URL("./fixtures/config-consumer.tpl", import.meta.url).pathname

export const addConsumer = (dir: string, name: string) => {
  const bundle = join(dir, "node_modules", name)
  write(
    join(bundle, "package.json"),
    json({
      name,
      version: "1.0.0",
      type: "module",
      main: "./index.mjs",
      exports: "./index.mjs",
      dsh: { bundle: { patch: "./cordis.patch.yml" } }
    })
  )
  write(join(bundle, "cordis.patch.yml"), json([]))
  write(join(bundle, "index.mjs"), readFileSync(CONSUMER_TEMPLATE, "utf8"))
}

/** A component that provides a Cordis service `foo`, so `inject: { foo }` entries have something to wait for. */
export const addProvider = (dir: string, name: string) => {
  const bundle = join(dir, "node_modules", name)
  write(
    join(bundle, "package.json"),
    json({
      name,
      version: "1.0.0",
      type: "module",
      main: "./index.mjs",
      exports: "./index.mjs",
      dsh: { bundle: { patch: "./cordis.patch.yml" } }
    })
  )
  write(join(bundle, "cordis.patch.yml"), json([]))
  write(
    join(bundle, "index.mjs"),
    [
      "import { Cordis } from \"@etsc/core\"",
      "class Foo extends Cordis.Service {",
      "  constructor(ctx) { super(ctx, \"foo\") }",
      "  config() { return this[Cordis.Service.resolveIntercept]() }",
      "}",
      "export function apply(ctx) { ctx.use(Foo) }",
      ""
    ].join("\n")
  )
}

export const write = (path: string, contents: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

export const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"

/** A bundle under `dir/node_modules/<name>` that provides `key` with `value` through its own patch entry. */
export const addBundle = (dir: string, name: string, key: string, value: string) => {
  const bundle = join(dir, "node_modules", name)
  write(
    join(bundle, "package.json"),
    json({
      name,
      version: "1.0.0",
      type: "module",
      main: "./index.mjs",
      exports: "./index.mjs",
      dsh: { bundle: { patch: "./cordis.patch.yml" } }
    })
  )
  write(join(bundle, "cordis.patch.yml"), json([{ insert: [{ id: name, name, config: { key, value } }] }]))
  write(join(bundle, "index.mjs"), readFileSync(TEMPLATE, "utf8"))
  write(join(bundle, "suffix.mjs"), "export const SUFFIX = \"\"\n")
}

export const matches = (
  observed: Observed,
  expected: Expectation,
  services: ReadonlyArray<string>
): boolean =>
  JSON.stringify([...observed.events].sort()) === JSON.stringify([...expected.events].sort())
  && JSON.stringify(observed.services) === JSON.stringify(Object.fromEntries(
      services.map((id) => [id, expected.services[id] ?? null])
    ))

/**
 * Runs each step: act, poll the observed trace and services until they match or the timeout passes, then wait a quiet
 * window so a trailing event still fails the step.
 */
export const runSteps = <E, R>(
  scenario: ReadonlyArray<Expectation>,
  services: ReadonlyArray<string>,
  actions: Record<string, () => void>,
  trace: ReadonlyArray<string>,
  observe: (cursor: number) => Effect.Effect<Observed, E, R>
): Effect.Effect<Steps, E | StepError, R> =>
  Effect.gen(function*() {
    const steps: Steps = {}
    let cursor = 0
    for (const expected of scenario) {
      const began = performance.now()
      const start = cursor
      actions[expected.name]!()
      let observed = yield* observe(start)
      while (!matches(observed, expected, services)) {
        if (performance.now() - began > TIMEOUT_MS) {
          return yield* new StepError({
            message: `[loader] ${expected.name}: ${JSON.stringify(observed)} is not ${JSON.stringify(expected)}`
          })
        }
        yield* Effect.sleep("50 millis")
        observed = yield* observe(start)
      }
      const ms = Math.round(performance.now() - began)
      // Quiet window: a trailing event after the expected state is a failure, not a pass.
      yield* Effect.sleep("300 millis")
      observed = yield* observe(start)
      if (!matches(observed, expected, services)) {
        return yield* new StepError({
          message: `[loader] ${expected.name}: state moved after settling ${JSON.stringify(observed)}`
        })
      }
      steps[expected.name] = { ...observed, ms }
      cursor = trace.length
    }
    return steps
  })
