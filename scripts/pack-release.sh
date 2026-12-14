#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

version="$(bun -p 'require("./packages/core/package.json").version')"
event_version="$(bun -p 'require("./packages/event/package.json").version')"
legacy_version="$(bun -p 'require("./packages/effect-ts-cordis/package.json").version')"
if [[ "$version" != "$event_version" || "$version" != "$legacy_version" || "$version" != "${1:-$version}" ]]; then
  echo "Release packages must use the release version (event: $event_version, core: $version, legacy: $legacy_version, requested: ${1:-$version})." >&2
  exit 1
fi

release_dir="$repo_dir/dist/release"
mkdir -p "$release_dir"
packages=(event core effect-ts-cordis shared session-persistence loader app-boot agent-runtime agent-permissions agent-headless session-persistence-jsonl context-compaction)
tarballs=()
for package in "${packages[@]}"; do
  filename="etsc-$package.tgz"
  if [[ "$package" == "effect-ts-cordis" ]]; then filename="effect-ts-cordis.tgz"; fi
  tarball="$release_dir/$filename"
  (cd "packages/$package" && bun pm pack --filename "$tarball")
  tarballs+=("$tarball")
done

consumer_dir="$(mktemp -d)"
trap 'rm -rf "$consumer_dir"' EXIT
effect_version="$(bun -p 'require("./node_modules/effect/package.json").version')"
cp "${tarballs[@]}" scripts/verify-release.ts scripts/verify-agent-runtime-release.ts \
  scripts/verify-core-standalone.ts scripts/verify-runtime-events.ts "$consumer_dir/"
cd "$consumer_dir"

bun -e '
  const [effect, ...packages] = process.argv.slice(1)
  const packed = Object.fromEntries(packages.map((pkg) => pkg === "effect-ts-cordis"
    ? [pkg, `./${pkg}.tgz`]
    : [`@etsc/${pkg}`, `./etsc-${pkg}.tgz`]))
  await Bun.write("package.json", JSON.stringify({
    name: "etsc-pack-consumer",
    private: true,
    type: "module",
    dependencies: { effect, ...packed },
    overrides: packed
  }))
' "$effect_version" "${packages[@]}"

bun install --ignore-scripts
bun verify-release.ts "$version"
bun verify-agent-runtime-release.ts
check_consumer_types() {
  "$repo_dir/node_modules/.bin/tsc" --ignoreConfig --noEmit --strict --skipLibCheck \
    --module preserve --moduleResolution bundler --allowImportingTsExtensions --lib ESNext \
    --typeRoots "$repo_dir/node_modules/@types" --types bun "$@"
}
# Declaration merging is program-wide. Compile each plugin selection independently.
check_consumer_types verify-core-standalone.ts
check_consumer_types verify-runtime-events.ts
check_consumer_types verify-release.ts verify-agent-runtime-release.ts
echo "Verified packaged exports, event types, and agent runtime startup."
