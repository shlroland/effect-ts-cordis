// A DSH component that reads the config its `foo` service was injected with, and traces it on start and stop.
export function apply(ctx) {
  const trace = (globalThis.__profileTrace ??= [])
  trace.push(`start:${JSON.stringify(ctx.foo.config())}`)
  ctx.effect(() => () => { trace.push("stop") })
}
