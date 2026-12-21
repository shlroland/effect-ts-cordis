import tailwindcss from "@tailwindcss/vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import react from "@vitejs/plugin-react"
import { fumadocsMdx } from "fumadocs-mdx/vite"
import { nitro } from "nitro/vite"
import { execFileSync } from "node:child_process"
import { defineConfig } from "vite"

const commitSha = (
  process.env.DOCS_COMMIT_SHA ?? process.env.GITHUB_SHA
    ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: import.meta.dirname, encoding: "utf8" })
).trim()

if (!/^[a-f0-9]{40}$/i.test(commitSha)) {
  throw new Error("Docs build requires a full Git commit SHA (DOCS_COMMIT_SHA or GITHUB_SHA).")
}

export default defineConfig({
  define: {
    __DOCS_COMMIT_SHA__: JSON.stringify(commitSha)
  },
  server: {
    port: 3000
  },
  preview: {
    host: "127.0.0.1"
  },
  plugins: [
    fumadocsMdx(),
    tailwindcss(),
    tanstackStart({
      pages: [{ path: "/" }, { path: "/zh" }, { path: "/docs" }, { path: "/zh/docs" }],
      prerender: {
        enabled: true,
        // Wrangler reloads as generated HTML is written to its assets directory.
        concurrency: 2,
        filter: (page) => !page.path.startsWith("/api/")
      }
    }),
    react(),
    nitro()
  ],
  resolve: {
    tsconfigPaths: true
  }
})
