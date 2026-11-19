# effect-ts-cordis

Effect v4 library created by create-effect-t-stack (`--template library`).

- Runtime: bun
- Package manager: bun
- Template: library (publishable single package)
- Auth / database / frontend: none

## Install

```sh
bun add effect-ts-cordis
# peer: effect@^4
```

## Scripts

- `bun install` — install dependencies
- `bun run check` — lint, typecheck, and test
- `bun run test` — run `bun test`

## Publish

Releases are tag-driven via [`.github/workflows/publish.yml`](.github/workflows/publish.yml) (npm OIDC trusted publishing).

1. First publish is **manual** (`npm publish --access public`) so the npm package exists.
2. On npm: Package → Settings → Trusted Publisher → GitHub Actions\
   Owner `shlroland`, Repo `effect-ts-cordis`, Workflow `publish.yml`.
3. Afterwards: bump `package.json` version → commit → `git tag vX.Y.Z` → `git push origin vX.Y.Z`.

## Nix (optional)

- `nix develop` — Bun + Node LTS + pnpm/yarn via `flake.nix`
