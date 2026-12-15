import type { BunPlugin } from "bun"
import { readFileSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import type * as Transform from "./Transform.ts"

// Keep onLoad synchronous for require() and load TypeScript only for candidate modules.
const loadTransform = () => {
  const { makeTransform }: typeof Transform = require("./Transform.ts")
  return makeTransform()
}

export const makeRequirements = (directory?: string): BunPlugin => ({
  name: "@etsc/bun-plugin",
  setup(build) {
    const root = directory === undefined ? "" : RegExp.escape(join(resolve(directory), sep))
    const filter = new RegExp(String.raw`^(?!.*[\\/]node_modules[\\/])${root}.*\.(?:m?ts|tsx)(?:[?#].*)?$`)
    let transform: ReturnType<typeof loadTransform> | undefined
    build.onLoad({ filter }, ({ path }) => {
      const file = path.replace(/[?#].*$/, "")
      const source = readFileSync(file, "utf8")
      const loader = file.endsWith(".tsx") ? "tsx" : "ts"
      if (!source.includes("@etsc/") || !source.includes("Plugin") || !/\.\s*(?:effect|gen)\b/.test(source)) {
        return { contents: source, loader }
      }
      transform ??= loadTransform()
      return { contents: transform(file, source, path !== file), loader }
    })
  }
})

export const requirements = makeRequirements()
