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
packages=(event core effect-ts-cordis shared session-persistence loader app-boot agent-runtime agent-permissions agent-headless session-persistence-jsonl token-meter context-compaction)
packed_path() {
  if [[ "$1" == "effect-ts-cordis" ]]; then
    printf '%s/%s.tgz' "$release_dir" "$1"
  else
    printf '%s/etsc-%s.tgz' "$release_dir" "$1"
  fi
}

for package in "${packages[@]}"; do
  tarball="$(packed_path "$package")"
  (cd "packages/$package" && bun pm pack --filename "$tarball")
done

consumer_dir="$(mktemp -d)"
trap 'rm -rf "$consumer_dir"' EXIT
effect_version="$(bun -p 'require("./node_modules/effect/package.json").version')"
check_consumer_types() {
  "$repo_dir/node_modules/.bin/tsc" --ignoreConfig --noEmit --strict --skipLibCheck \
    --module preserve --moduleResolution bundler --allowImportingTsExtensions --lib ESNext \
    --typeRoots "$repo_dir/node_modules/@types" --types bun "$@"
}

install_consumer() {
  local package
  for package in "$@"; do
    cp "$(packed_path "$package")" .
  done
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
  ' "$effect_version" "$@"

  bun install --ignore-scripts
}

# Sibling projects keep the minimal consumer out of the full consumer's module search path.
mkdir "$consumer_dir/basic" "$consumer_dir/full"
(
  cd "$consumer_dir/basic"
  install_consumer event shared core session-persistence agent-runtime agent-headless
  cp "$repo_dir"/examples/agent-headless/{Task,OneShot}.ts .
  bun --no-install -e '
    import assert from "node:assert/strict"
    assert.throws(() => Bun.resolveSync("@etsc/agent-permissions", process.cwd()), { code: "ERR_MODULE_NOT_FOUND" })
    assert.throws(() => Bun.resolveSync("@etsc/token-meter", process.cwd()), { code: "ERR_MODULE_NOT_FOUND" })
  '
  bun --no-install OneShot.ts
  check_consumer_types OneShot.ts
  echo "Verified a headless command without @etsc/agent-permissions."
)

cp scripts/verify-release.ts scripts/verify-agent-runtime-release.ts \
  scripts/verify-core-standalone.ts scripts/verify-runtime-events.ts "$consumer_dir/full/"
mkdir -p "$consumer_dir/full/examples/agent-headless" "$consumer_dir/full/test/agent"
cp examples/agent-headless/*.ts "$consumer_dir/full/examples/agent-headless/"
cp test/agent/headless-examples.test.ts "$consumer_dir/full/test/agent/"
cd "$consumer_dir/full"
install_consumer "${packages[@]}"
bun verify-release.ts "$version"
bun verify-agent-runtime-release.ts
bun test test/agent/headless-examples.test.ts
# Declaration merging is program-wide. Compile each plugin selection independently.
check_consumer_types verify-core-standalone.ts
check_consumer_types verify-runtime-events.ts
check_consumer_types verify-release.ts verify-agent-runtime-release.ts examples/agent-headless/LongLived.ts
echo "Verified packaged exports, event types, and agent runtime startup."
