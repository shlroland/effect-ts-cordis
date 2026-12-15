# effect-ts-cordis

An Effect v4 plugin runtime with a Cordis compatibility bridge. The repository uses Bun workspaces.

## Install

For new projects, install the core package with its Effect peer dependency.

```sh
bun add @etsc/core@alpha 'effect@^4.1.4'
```

Existing projects can keep importing from `effect-ts-cordis`. That package forwards the original entry points to the same version of `@etsc/core`.

New plugins can declare events with `declare module "@etsc/core/event-map"`. Existing declarations at `effect-ts-cordis/engine/Events/EventMap` still contribute to `Events`.

## Develop

- `bun install` installs the workspace dependencies.
- `bun run check` runs lint, type checking, and tests.
- `bun run pack:release` prepares the npm tarballs in `dist/release` and checks them in a separate Bun project.

Run `bun examples/minimal-app/Run.ts` to start the empty TOML profile and close it at the end of the command. An application can call `boot` from `@etsc/app-boot` inside its Effect Scope to keep the profile running for the lifetime of that Scope.

Run `bun examples/bun-plugin/Run.ts` for a minimal example or `bun examples/native-plugin-lifecycle.ts` to see consumers pause and resume as a provider is replaced. The repository enables the [Bun plugin](packages/bun-plugin/README.md) for `examples/` so each native plugin can read services with `yield* Tag` and let Bun infer its runtime dependencies.

Run `bun run demo:dsh:install` once, then `bun run demo:dsh` to [run an ETSC plugin in the official DSH WebUI](examples/dsh-web/README.md#native-plugin-demo). The demo uses Node.js for DSH's PTC runtime and keeps DSH's Standard agent preset and AgentLoop.

## Documentation

The Fumadocs site runs on TanStack Start and explains the runtime architecture and APIs in Chinese.

```sh
bun run docs:dev
bun run docs:build
```

The site source lives in [`packages/docs`](packages/docs).

## Release

The [publish workflow](.github/workflows/publish.yml) verifies the npm tarballs and publishes `@etsc/core` and `effect-ts-cordis` in dependency order to the npm `alpha` tag through trusted publishing.

1. Set the same version in both public workspace manifests and run `bun install` to update the lockfile.
2. To submit the core tarball for manual approval, run `bun run pack:release` and `npm stage publish ./dist/release/etsc-core.tgz --access public --tag alpha` with an npm account that has write access to `@etsc`.
3. In both npm packages' settings, authorize the GitHub Actions trusted publisher for owner `shlroland`, repository `effect-ts-cordis`, and workflow `publish.yml`. Allow `npm publish`.
4. Commit the release changes, then create and push the matching `vX.Y.Z` tag. The workflow skips versions already published.

### Agent runtime preview

The preview release of the [agent runtime](packages/agent-runtime/README.md), boot and loader, shared utilities, persistence plugins, and context compaction uses the npm `alpha` tag. Run `bun run pack:release` to verify the default suite and explicit subpath profiles against the tarballs. Publish dependencies before their consumers, in the order listed in [`pack-release.sh`](scripts/pack-release.sh).

## Nix (optional)

Run `nix develop` to open the development shell.
