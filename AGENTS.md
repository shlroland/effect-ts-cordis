# AGENTS.md — effect-ts-cordis

Effect **v4** library scaffolded by `create-effect-t-stack --template library`.

Architecture baseline (Effect-first engine → S6 Cordis facade → S7 native plugin paradigm): [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Learning more about Effect

Before writing Effect code, read Effect guidance first (skills / MCP / upstream docs). Prefer idioms from Effect source over training-data guesses.

When the `skills` addon is present, start with `.agents/skills/effect-ts/SKILL.md`.

## Conventions

- Named exports only (no `export default` in library code)
- PascalCase modules; `Context.Service`, `Schema.TaggedError`, `Effect.fn`
- `.ts` extensions in relative imports
- Run `bun run lint` for Bun Lint with `.oxlintrc.json`, `packages/effect-oxc` and dprint. Use `bun run lint-fix` for automatic fixes.
- **Instance** = Cordis `Fiber` analogue (plugin lifecycle). **Fiber** = Effect concurrency only. Never name domain types `Fiber`.

## DeepSeek Harness upgrades

Use the RC channel for DSH. Check npm's `next` tag for candidates and pin every DSH package to the same exact `X.Y.Z-rc.N` version. Keep the current pin if no newer RC is available. Follow [the upgrade procedure](docs/DEPENDENCY-UPGRADES.md#dsh-rc) for the source revision, fixtures and PTY patch.

## Agent skills

### Issue tracker

GitHub Issues via `gh` (`shlroland/effect-ts-cordis`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `CONTEXT.md` + `docs/adr/`. See `docs/agents/domain.md`.

## Scripts

- `bun run check` — lint, typecheck, test
- `bun run test` — `bun test`
- `bun run check-types` — `tsc --noEmit`
