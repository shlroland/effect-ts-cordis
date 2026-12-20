# Workspace tools

Native Effect tools registered with `@etsc/agent-runtime` Tools. Provides UTF-8 `read`, `write`, and `edit`, plus optional `search`, `shell`, and `skill` tools.

```ts
import { toolsPlugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { workspaceToolsPlugin } from "@etsc/workspace-tools"

const graph = workspaceToolsPlugin({ cwd: "/absolute/workspace" }).pipe(
  Plugin.provide(toolsPlugin())
)
```

Launch the graph with `App.launch` in a Scope, supplying Effect `FileSystem` and `Path` services. Alternatively, load this package as a profile entry with `config.cwd` set to an absolute directory. Tools disappear when the plugin unloads.

## Binding file and process tools to an Environment

The standalone `{ cwd }` entry uses Local. To run tools in a named environment, install a provider and use the following profile entries alongside Tools.

```toml
[[plugins]]
id = "environment"
name = "@etsc/environment"
config = { provider = "external", id = "project-a" }

[[plugins]]
id = "workspace"
name = "@etsc/workspace-tools/workspace"
config = { environment = "bound", cwd = "/project/app" }

[[plugins]]
id = "files"
name = "@etsc/workspace-tools"
```

File, shell and search plugins inherit the Workspace binding and root when they omit cwd. Setting a tool cwd selects the standalone entry. **Include `environment = "bound"` on that entry whenever you supply a cwd for a bound environment.** For example, use `workspaceToolsPlugin({ environment: "bound", cwd: "/project/subdir" })`. Installing an Environment alone does not redirect legacy local entries. An explicit binding requires Environment and its workspace file capability. Missing services never trigger a Local retry.

Use separate plugin graphs to use different environments concurrently. Session grants include the binding identity. Closing a binding cancels its pending approvals and in-flight calls. Session history can be reopened through the host persistence service independently of the Environment.

Read, write, edit, shell and search share the binding used for permission checks. Grants include the binding identity. Edit supplies the original bytes as a commit condition. Local checks those bytes before rename and reports a conflict if the content changed. An independent writer can still race the final check. Direct writes replace content unconditionally.

Add `@etsc/workspace-tools/shell` and `@etsc/workspace-tools/search` as separate profile entries to enable processes. Shell requires merged output. Search requires split output. Each checks the selected provider at registration. The target environment resolves `shellPath`, `rgPath` and the working directory.

Instructions and Skills use the Workspace binding for discovery and reads. Both require typed directory listing. Skills also require scoped file opening that rejects symbolic links at the final path component. Binding a Workspace to a provider that lacks these capabilities leaves the corresponding plugin unavailable. Local grants host access.

## Shared workspace and project instructions

Set `cwd` once with `@etsc/workspace-tools/workspace`. File, search, and shell plugins inherit it when their own config omits `cwd`. An explicit tool `cwd` still takes precedence. The workspace can also set an absolute `root`. Otherwise it uses the closest Git root at or above `cwd`, including worktrees with a `.git` file. A plain directory uses `cwd` as its root.

```toml
[[plugins]]
id = "runtime"
name = "@etsc/agent-runtime"

[[plugins]]
id = "workspace"
name = "@etsc/workspace-tools/workspace"
config = { cwd = "/absolute/workspace" }

[[plugins]]
id = "instructions"
name = "@etsc/workspace-tools/instructions"
config = { instructions = ["GEMINI.md"] }

[[plugins]]
id = "files"
name = "@etsc/workspace-tools"

[[plugins]]
id = "search"
name = "@etsc/workspace-tools/search"

[[plugins]]
id = "shell"
name = "@etsc/workspace-tools/shell"
```

The instructions plugin validates the baseline at startup. It walks from `root` to `cwd`, taking `AGENTS.md` or falling back to `CLAUDE.md` in each directory. It includes Cursor `.cursor/rules/**/*.mdc` with `alwaysApply: true`, Claude `.claude/rules/**/*.md` without a `paths` filter and explicitly listed Markdown files in order. Paths resolve from the workspace root. Each source is labeled and deduplicated by its real path inside the root.

Each request uses successful `read`, `write` and `edit` results in the visible history to discover directory instructions and match Cursor `globs` and Claude `paths` against workspace-relative paths. Rules discovered by a write or edit apply from the next model request. Put requirements for the first write in the baseline.

The plugin appends the baseline and subsequent changes as session context messages. The model sees the text in a user-role message. Source and version metadata stay in the session log. Reopening or reverting a session uses the visible history to determine which updates are needed. See the [design decisions](../../docs/adr/0005-workspace-tools-and-instructions.md).

Omit `instructions` when automatic discovery is enough. The defaults are `maxFileBytes = 16384` per file and `maxTotalBytes = 65536` for the active rendered rules. A missing configured file or a budget violation fails instruction plugin startup. During a session, the plugin logs and skips sections that exceed the remaining total budget. Invalid or oversized individual instruction files fail request preparation until corrected.

## Skills

Add the skills plugin to a profile with the agent runtime and shared workspace. For programmatic composition, use `skillsPlugin(options)` with `Workspace`, `Tools`, and `ContextMessages`.

```toml
[[plugins]]
id = "skills"
name = "@etsc/workspace-tools/skills"
```

Create `.agents/skills/review/SKILL.md` in the project.

```markdown
---
name: review
description: Review a change for regressions and missing tests.
---

Read references/checklist.md and report the most important findings first.
```

The plugin recursively scans `.agents/skills`, `.claude/skills`, `.opencode/skills`, and `.pi/skills` at each directory from `cwd` up to the workspace root. It stops descending at a directory with `SKILL.md` and skips hidden subdirectories and `node_modules`. Add extra roots with `config.directories`. Relative paths resolve inside the workspace root. Absolute paths select a separate tree in the same environment. For personal Skills, configure a local directory with Local or have the provider make the directory available at a target path such as `/mnt/skills`. Nested links must stay within their skill tree. The plugin deduplicates real directories and rejects symlinked `SKILL.md` files.

The YAML header must fit in 8 KiB. Use a name of up to 64 lowercase ASCII letters and digits with optional single hyphens between words, and a nonempty description of up to 1024 characters. Inspect `Skills.catalog` and `Skills.diagnostics` on the registered service for paths, invocation settings, and invalid files. Reload the plugin after changing metadata or adding or removing skills.

The first valid definition of each name wins. The nearest workspace directory takes priority. Within each directory the order is `.agents`, `.claude`, `.opencode`, then `.pi`. Extra `directories` come last in configuration order. The scan visits children in sorted name order, depth first. Both invocation paths use the same definition even if one path is disabled. Set `config.warnOnConflict = true` to log selected and ignored paths and include them in `Skills.diagnostics`. Conflicts are silent by default.

- **Model invocation** uses `skill({ name: "review" })`. The model receives eligible summaries as context. The tool goes through normal approval and returns `{ name, path, baseDir, content }` as its result. Set `disable-model-invocation: true` to hide a skill and reject calls by name.
- **Explicit invocation** starts a user input with `/skill:review check the parser` or `/skill review check the parser`. The original input stays intact. The plugin adds the body and base directory as a one-time context message before the model request. This expansion checks the same skill permission as the model tool, including for user-only skills. Set `user-invocable: false` to disable this form. Unknown or unavailable names fail the step before requesting the model.

Both paths load the current body on demand. Resolve relative resources such as `references/checklist.md` against `baseDir` and use the ordinary file tools to access them. Loading a skill never runs scripts or changes permissions. The plugin ignores `allowed-tools`. Enable discovery only for trusted sources.

The default `maxFileBytes` is 65536 for the entire file. Set `maxCatalogBytes` to cap the sorted model catalog in UTF-8 bytes after filtering denied entries. Both invocation paths remain available for omitted entries subject to their respective permissions.

Set `config.dynamicCatalogBudget = true` to share the agent's step budget. The default is false. With a budget snapshot, Skills use 2% of the effective input capacity, rounded down, subject to `maxCatalogBytes`. Byte-based snapshots and steps without a snapshot use a 32768-byte ceiling unless configured otherwise. Each preparation counts the catalog messages still visible in the session, including withdrawals, and preserves the published description allocations. Deletions, permission changes and disabling autoinvocation withdraw the applicable summaries even when the remaining allowance is zero. Compaction releases the allowance for catalog messages removed from the projection. The dynamic mode reports discovery diagnostics through `Skills.diagnostics` and may include an omission notice in the initial or rebuilt catalog when space permits.

## Permission targets

Enable the [@etsc/agent-permissions plugin](../agent-permissions/README.md#tool-permissions) to evaluate the following actions.

| Tool              | Action   | Resource                                                                                     |
| ----------------- | -------- | -------------------------------------------------------------------------------------------- |
| `read`            | `read`   | Canonical absolute path                                                                      |
| `write`, `edit`   | `edit`   | Canonical destination, including missing components below an existing directory              |
| `search`          | `search` | File or directory passed to ripgrep                                                          |
| `shell`           | `shell`  | Full command, with the canonical working directory included in the request and session grant |
| `skill`, `/skill` | `skill`  | Skill name                                                                                   |

A path outside the workspace root also requires `external_directory` for the same absolute target. A standalone tool configured with its own `cwd` uses that directory as the root. Configure search separately because an approved directory search can reveal matching lines from any included file. An approved Local command runs with host access. Use operating system isolation for untrusted processes. The policy controls tool dispatch and explicit skill expansion. Configured instructions and Skill discovery roots are selected by the host and resolved in the Workspace environment.

## File tools

`read({ path, offset?, limit? })` accepts relative or absolute paths. Offset starts at 1; offset and limit must be positive integers. Relative paths resolve against the fixed configured cwd. No shell expansion is performed. Absolute paths and symlinks follow the supplied filesystem's rules; cwd does not enforce confinement.

Results contain `path`, unmodified UTF-8 `content`, a nullable inclusive line `range`, and `continuation`. When continuation has kind `next`, pass its offset to read the following window. Lines include their original newline, including CRLF. A terminal newline does not create an additional empty line. Empty files have null range. Offsets past the end fail.

Defaults are 2,000 lines and 50 KiB of UTF-8 content. Configure `maxLines` and `maxBytes` on the plugin. A requested limit is capped at maxLines. Only complete lines are returned. A line exceeding maxBytes fails when it is the first selected line; otherwise it is left for the next call. When enabled, `shell` can inspect oversized lines in smaller chunks. The result envelope is outside the content byte budget.

Reads use a scoped file handle and bounded chunks, retain only the selected window, and stop after detecting further content. They do not compute total line counts. Directories, non-regular files, detected NUL-containing binary data, and invalid UTF-8 fail. Validation covers consumed chunks, not unread portions of the file. Reads do not provide a stable snapshot when external writers modify the file.

`read` can run in parallel. Cancellation closes the file handle.

`write({ path, content })` creates a file or completely replaces a regular file. It accepts the same absolute and relative paths as `read`, creates missing parent directories, and writes UTF-8 without adding a newline. Empty content creates an empty file. The result contains the absolute `path` and `bytesWritten`.

`edit({ path, edits: [{ oldText, newText }] })` replaces one or more regions in an existing UTF-8 text file. All changes match against the original file and must each identify a unique, non-overlapping region. Use an empty `newText` to delete a match. A single change can also be passed as `edit({ path, oldText, newText })`.

Edits match with LF line endings, then try normalized punctuation and trailing whitespace if needed. Unchanged lines keep their original text and line endings. An invalid batch leaves the file intact. The result contains the absolute `path` and `bytesWritten` for the updated file.

All three tools use the existing Tools approval hooks. `write` and `edit` share one lock per workspace plugin. An edit reads and matches the file while holding that lock. Both tools stage content under the target's parent directory and publish it with one rename. Failure or cancellation before publication leaves the destination intact and removes the staging files. Parent directories created by `write` can remain. A published change remains in place if cancellation arrives afterward.

`write` and `edit` reject symbolic links at the destination itself and preserve the ordinary permission bits of regular files. Replacement changes the file at that path, so other hard links continue pointing to the old file. External processes can still modify the file independently. `write` can replace a file regardless of prior reads.

## Search

Enable `searchToolsPlugin({ cwd })` or add `@etsc/workspace-tools/search` as a profile entry. The plugin needs ripgrep on `PATH` or an absolute `config.rgPath`. An unavailable executable is reported when a search runs. For Local execution, hosts using `App.launch` supply Effect `FileSystem`, `Path`, and `ChildProcessSpawner`. The Bun profile loader supplies them.

`search({ pattern, path?, glob?, literal?, caseSensitive?, limit? })` searches an approved file or directory. `path` defaults to the configured workspace directory. Search uses ripgrep regular expressions by default. Set `literal: true` for exact text or `caseSensitive: false` to ignore case. Directory searches follow ripgrep's ignore rules, include hidden files, and exclude `.git`. An explicit `glob` can include files that ripgrep would ordinarily ignore.

Results contain `matches` with an absolute `path`, a 1-based `line`, and `text`. Pass the path and line to `read` for surrounding context. Long matching lines include a preview around the first match and `textTruncated: true`. The result's `truncated` flag indicates that more matches might exist when collection stops at a limit. The plugin defaults to 100 matches, 50 KiB of serialized match content, and a 15-second timeout. Configure `maxMatches`, `maxOutputBytes`, and `timeoutMs` on the plugin. Caller-supplied `limit` is capped by `maxMatches`.

## Shell

Enable `shellToolsPlugin({ cwd })` alongside the file tools, or add `@etsc/workspace-tools/shell` as a profile entry with `config.cwd` set to an absolute directory. Supply a host `FileSystem` for temporary logs. Local execution also uses `Path` and `ChildProcessSpawner`. The Bun profile loader supplies these services.

`shell({ command, timeoutMs? })` runs an approved command in the configured `cwd`. The host can set an absolute `shellPath` for a shell that accepts `-c`, such as `/bin/bash`. The default is `/bin/sh` for macOS and Linux. The plugin also configures the default `timeoutMs` (120,000), `maxOutputBytes` (50 KiB), and `maxOutputLines` (2,000). Local processes run with the host's filesystem and network permissions.

An exited command returns `status: "exited"` and `exitCode`, including when the exit code is nonzero. A timed-out command returns `status: "timed-out"`. Both report combined `output` and a `truncated` flag. The preview keeps the tail within both configured limits. For Local and other bindings that share host paths, when output exceeds either limit, `fullOutputPath` points to the complete captured log until the plugin unloads. A log write failure reports `fullOutputError` and still returns the preview. Other bindings receive only the preview and truncation flag for captured output. Log paths and host write errors stay private. Timeouts and cancellation close the process scope before the call settles.

Run `bun test test/workspace-tools` for integration checks through the public Tools API.
