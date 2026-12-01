export function apply() {
  const trace = (globalThis.__applyTrace ??= [])
  trace.push("start:__VERSION__")
  throw new Error("activation failed")
}
