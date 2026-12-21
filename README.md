# effect-ts-cordis

An Effect v4 plugin runtime with a Cordis compatibility bridge. The repository uses Bun workspaces.

## Install

For new projects, install the core package with its Effect peer dependency.

```sh
bun add @etsc/core@alpha 'effect@^4.2.1'
```

Existing projects can keep importing from `effect-ts-cordis`. That package forwards the original entry points to the same version of `@etsc/core`.

The standalone [@etsc/event](packages/event/README.md) package exports `Events`, `SubscriptionRef` and `EventFeed`. New plugins can declare events with `declare module "@etsc/core/event-map"`. Existing declarations at `effect-ts-cordis/engine/Events/EventMap` still contribute to `Events`.

## Develop

Use the Bun version pinned by `packageManager` in [package.json](package.json). With [mise](https://mise.jdx.dev/lang/bun.html), review [mise.toml](mise.toml) on first checkout and run the following from the repository root.

```sh
mise trust
mise install bun
mise exec -- bun install --frozen-lockfile
mise exec -- bun run check
```

An activated mise shell selects Bun automatically. The root install, check and test commands reject a mismatched runtime. When updating Bun, change `packageManager` and `@types/bun` together, run `mise install bun`, then regenerate `bun.lock` with `mise exec -- bun install`. Running `bun upgrade` inside a mise installation can overwrite a different version's binary.

- `bun install` installs the workspace dependencies and patches TypeScript 7.1.2 with `@effect/tsgo` for Effect diagnostics. Keep these versions compatible when updating the compiler.
- `bun run check-types` runs the patched compiler. Use `bun run effect:diagnostics` for the Effect report in JSON.
- `bun run lint` checks `packages` and `test` with Bun's built-in linter and the [Effect rules](packages/effect-oxc/src/oxlint/index.ts), then checks formatting with dprint. Use `bun run lint-fix` to apply fixes.
- For a single file, run `bun lint --no-script path/to/file.ts`. The flag bypasses the workspace's `lint` script.
- `bun run check` runs lint, type checking, and tests.
- `bun run pack:release` prepares the npm tarballs in `dist/release` and checks them in separate Bun projects with and without the permissions plugin.

Run `bun examples/minimal-app/Run.ts` to start the empty TOML profile and close it at the end of the command. An application can call `boot` from `@etsc/app-boot` inside its Effect Scope to keep the profile running for the lifetime of that Scope.

Run `bun examples/bun-plugin/Run.ts` for a minimal example or `bun examples/native-plugin-lifecycle.ts` to see consumers pause and resume as a provider is replaced. The repository enables the [Bun plugin](packages/bun-plugin/README.md) for `examples/` so each native plugin can read services with `yield* Tag` and let Bun infer its runtime dependencies.

Run `bun run demo:dsh:install` once, then `bun run demo:dsh` to [run an ETSC plugin in the official DSH WebUI](examples/dsh-web/README.md#native-plugin-demo). The demo uses Node.js for DSH's PTC runtime and keeps DSH's Standard agent preset and AgentLoop.

### Headless Agent examples

Run the [headless hosts](examples/agent-headless/README.md) with the same simulated model and in-memory tool. No model credentials are required.

```sh
bun examples/agent-headless/OneShot.ts
bun examples/agent-headless/LongLived.ts
bun examples/agent-headless/LongLived.ts --reject
```

The [Headless API](packages/agent-headless/README.md) supports live output, reconnection, turn controls and optional approvals.

## Documentation

The Fumadocs site runs on TanStack Start and explains the runtime architecture and APIs in Chinese.

```sh
bun run docs:dev
bun run docs:build
```

The site source lives in [`packages/docs`](packages/docs).

See [Repeat tool reminders](packages/agent-runtime/README.md#repeat-tool-reminders) for setup examples and how the agent detects consecutive calls with identical results.

## Release

The [publish workflow](.github/workflows/publish.yml) verifies the npm tarballs and publishes `@etsc/event`, `@etsc/core` and `effect-ts-cordis` in dependency order to the npm `alpha` tag through trusted publishing.

1. Set the same version in the event, core and legacy workspace manifests and run `bun install` to update the lockfile.
2. For manual releases, stage `etsc-event.tgz` before `etsc-core.tgz`. To submit the core tarball for manual approval, run `bun run pack:release` and `npm stage publish ./dist/release/etsc-core.tgz --access public --tag alpha` with an npm account that has write access to `@etsc`.
3. In the settings for all three npm packages, authorize the GitHub Actions trusted publisher for owner `shlroland`, repository `effect-ts-cordis`, and workflow `publish.yml`. Allow `npm publish`.
4. Commit the release changes, then create and push the matching `vX.Y.Z` tag. The workflow skips versions already published.

### Agent runtime preview

The preview release of the [agent runtime](packages/agent-runtime/README.md), boot and loader, shared utilities, persistence plugins, and context compaction uses the npm `alpha` tag. Run `bun run pack:release` to verify the default suite and explicit subpath profiles against the tarballs. Publish dependencies before their consumers, in the order listed in [`pack-release.sh`](scripts/pack-release.sh).

## Nix (optional)

Run `nix develop` to open the development shell. The shell uses mise to install and select the project's pinned Bun version.
