import { SUFFIX } from "./suffix.mjs"

export function apply(ctx, config) {
  const value = `${config.value}${SUFFIX}`
  const trace = (globalThis.__profileTrace ??= [])
  trace.push(`start:${config.key}=${value}`)
  ctx.provide(config.key, value)
  ctx.effect(() => () => { trace.push(`stop:${config.key}`) })
}
