import type { BunPlugin } from "bun"
import { readFileSync } from "node:fs"
import { makeTransform } from "./Transform.ts"

export const requirements: BunPlugin = {
  name: "@etsc/bun-plugin",
  setup(build) {
    const transform = makeTransform()
    build.onLoad({ filter: /^(?!.*[\\/]node_modules[\\/]).*\.(?:m?ts|tsx)(?:[?#].*)?$/ }, ({ path }) => {
      const file = path.replace(/[?#].*$/, "")
      const source = readFileSync(file, "utf8")
      const contents = transform(file, source, path !== file)
      return { contents, loader: file.endsWith(".tsx") ? "tsx" : "ts" }
    })
  }
}
