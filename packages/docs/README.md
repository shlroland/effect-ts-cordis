# Documentation site

Run `bun run docs:dev` or `bun run docs:build` from the repository root.

The homepage displays the build commit. Vite injects it into both the client and
server bundles, using the first available value:

1. `DOCS_COMMIT_SHA` (explicit build configuration).
2. `GITHUB_SHA` (provided by GitHub Actions).
3. `git rev-parse HEAD` (local checkout).

Use a full 40-character commit SHA. Builds without a Git checkout must set one of
these environment variables. The check workflow builds the site with `github.sha`.
Restart the dev server after changing commits to refresh the displayed version.

This identifies the site build; historical baselines in individual articles remain
independent.
