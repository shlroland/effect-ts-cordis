# Code review for effect-ts-cordis

For Registry and Instance changes, compare the PR with its linked issue and report concrete behavior that violates an acceptance criterion. Check that a provider waits for every dependent Instance to finish cleanup, including interruption during registration, replacement of a binding, and realm moves. A consumer must use the binding it checked for readiness and retain its committed view during unload.

Review Effect v4 Scope ownership, finalizer order, interruption, and status transitions. Prefer tests through `Instance.use`, `App.launch`, or the Cordis facade. Ask for a focused regression test when a behavior change lacks one. Cite the changed lines and a reproducible scenario. Avoid style-only comments.

The repository uses `bun run check` and the DSH parity job in `.github/workflows/check.yml`. See `CONTEXT.md` and `docs/adr/0001-effect-first-over-cordis-parity.md` for lifecycle vocabulary and architectural constraints.
