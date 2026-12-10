declare const __DOCS_COMMIT_SHA__: string

export const buildInfo = {
  commitSha: __DOCS_COMMIT_SHA__,
  shortCommitSha: __DOCS_COMMIT_SHA__.slice(0, 7),
  sourceUrl: `https://github.com/shlroland/effect-ts-cordis/tree/${__DOCS_COMMIT_SHA__}`
}
