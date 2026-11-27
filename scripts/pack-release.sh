#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

version="$(bun -p 'require("./packages/core/package.json").version')"
legacy_version="$(bun -p 'require("./packages/effect-ts-cordis/package.json").version')"
if [[ "$version" != "$legacy_version" || "$version" != "${1:-$version}" ]]; then
  echo "Both packages must use the release version (core: $version, legacy: $legacy_version, requested: ${1:-$version})." >&2
  exit 1
fi

release_dir="$repo_dir/dist/release"
mkdir -p "$release_dir"
(cd packages/core && bun pm pack --filename "$release_dir/etsc-core.tgz")
(cd packages/effect-ts-cordis && bun pm pack --filename "$release_dir/effect-ts-cordis.tgz")

consumer_dir="$(mktemp -d)"
trap 'rm -rf "$consumer_dir"' EXIT
effect_version="$(bun -p 'require("./node_modules/effect/package.json").version')"
cp "$release_dir"/{etsc-core,effect-ts-cordis}.tgz scripts/verify-release.ts "$consumer_dir/"
cd "$consumer_dir"

cat > package.json <<MANIFEST
{
  "name": "etsc-pack-consumer",
  "private": true,
  "type": "module",
  "dependencies": {
    "effect": "$effect_version",
    "@etsc/core": "./etsc-core.tgz",
    "effect-ts-cordis": "./effect-ts-cordis.tgz"
  },
  "overrides": {
    "@etsc/core": "./etsc-core.tgz"
  }
}
MANIFEST

bun install --ignore-scripts
bun verify-release.ts "$version"
"$repo_dir/node_modules/.bin/tsc" --ignoreConfig --noEmit --strict --skipLibCheck \
  --module preserve --moduleResolution bundler --allowImportingTsExtensions --lib ESNext \
  --typeRoots "$repo_dir/node_modules/@types" --types bun verify-release.ts
echo "Verified runtime exports and event types in both packed packages."
