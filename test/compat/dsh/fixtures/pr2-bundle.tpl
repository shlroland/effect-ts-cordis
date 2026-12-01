export function apply(ctx, config) {
  const trace = (globalThis.__profileTrace ??= [])
  trace.push(`start:${config.key}=${config.value}`)
  ctx.provide(config.key, config.value)
  ctx.effect(() => () => { trace.push(`stop:${config.key}`) })
}
