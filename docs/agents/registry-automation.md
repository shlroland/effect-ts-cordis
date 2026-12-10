# Registry issue and PR automation

Registry fixes use the issue form in `.github/ISSUE_TEMPLATE/registry-bug.yml` and the PR template in `.github/PULL_REQUEST_TEMPLATE/registry-fix.md`.

For branches named `registry-fix/*`, the `Registry PR` workflow requires one open issue labeled `ready-for-agent`, linked on its own line with `Closes #<number>`. The PR must describe the observable behavior and its regression test. The job runs when the PR is opened, edited, or updated.

Every PR runs the `check` and `dsh-parity` jobs in `.github/workflows/check.yml`. Repository ruleset [29209246](https://github.com/shlroland/effect-ts-cordis/rules/29209246) requires both jobs and `registry-pr` before merging into `main`. The Registry job is skipped successfully on other branches.

The `.github/workflows/codeql.yml` workflow scans JavaScript/TypeScript and GitHub Actions on PRs and `main`. The same ruleset requires CodeQL results and blocks new errors or high-severity security alerts. CodeQL detects issues covered by its queries; it does not review Registry lifecycle semantics. The file `.github/copilot-instructions.md` records lifecycle review criteria for a future Copilot reviewer. GitHub currently rejects Copilot review requests for this account with `ACTOR_INELIGIBLE`, so no AI review is active.
