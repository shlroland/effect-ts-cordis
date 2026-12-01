export function apply(ctx, config = {}) {
  const trace = (globalThis.__applyTrace ??= [])
  trace.push("start:__VERSION__")
  ctx.effect(() => () => { trace.push("stop:__VERSION__") })
}
