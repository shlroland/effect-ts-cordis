# Workspace tools

Native Effect tools registered with `@etsc/agent-runtime` Tools. Provides UTF-8 `read`, `write`, and `edit`, plus optional `search` and `shell` tools.

```ts
import { toolsPlugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { workspaceToolsPlugin } from "@etsc/workspace-tools"

const graph = workspaceToolsPlugin({ cwd: "/absolute/workspace" }).pipe(
  Plugin.provide(toolsPlugin())
)
```

Launch the graph with `App.launch` in a Scope, supplying Effect `FileSystem` and `Path` services. Alternatively, load this package as a profile entry with `config.cwd` set to an absolute directory. Tools disappear when the plugin unloads.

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

## Permission targets

Enable the [runtime permissions plugin](../agent-runtime/README.md#tool-permissions) to evaluate the following actions.

| Tool            | Action   | Resource                                                                                     |
| --------------- | -------- | -------------------------------------------------------------------------------------------- |
| `read`          | `read`   | Canonical absolute path                                                                      |
| `write`, `edit` | `edit`   | Canonical destination, including missing components below an existing directory              |
| `search`        | `search` | File or directory passed to ripgrep                                                          |
| `shell`         | `shell`  | Full command, with the canonical working directory included in the request and session grant |

A path outside the workspace root also requires `external_directory` for the same absolute target. A standalone tool configured with its own `cwd` uses that directory as the root. Configure search separately because an approved directory search can reveal matching lines from any included file. An approved command runs with host access. Use operating system isolation for untrusted processes. The policy controls tool dispatch. Host-side discovery of configured instructions remains a trusted operation.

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

Enable `searchToolsPlugin({ cwd })` or add `@etsc/workspace-tools/search` as a profile entry. The plugin needs ripgrep on `PATH` or an absolute `config.rgPath`. An unavailable executable is reported when a search runs. Hosts using `App.launch` supply Effect `FileSystem`, `Path`, and `ChildProcessSpawner`. The Bun profile loader supplies them.

`search({ pattern, path?, glob?, literal?, caseSensitive?, limit? })` searches an approved file or directory. `path` defaults to the configured workspace directory. Search uses ripgrep regular expressions by default. Set `literal: true` for exact text or `caseSensitive: false` to ignore case. Directory searches follow ripgrep's ignore rules, include hidden files, and exclude `.git`. An explicit `glob` can include files that ripgrep would ordinarily ignore.

Results contain `matches` with an absolute `path`, a 1-based `line`, and `text`. Pass the path and line to `read` for surrounding context. Long matching lines include a preview around the first match and `textTruncated: true`. The result's `truncated` flag indicates that more matches might exist when collection stops at a limit. The plugin defaults to 100 matches, 50 KiB of serialized match content, and a 15-second timeout. Configure `maxMatches`, `maxOutputBytes`, and `timeoutMs` on the plugin. Caller-supplied `limit` is capped by `maxMatches`.

## Shell

Enable `shellToolsPlugin({ cwd })` alongside the file tools, or add `@etsc/workspace-tools/shell` as a profile entry with `config.cwd` set to an absolute directory. Hosts using `App.launch` directly supply Effect `Path` and `ChildProcessSpawner`. The Bun profile loader supplies both.

`shell({ command, timeoutMs? })` runs an approved command in the configured `cwd`. The host can set an absolute `shellPath` for a shell that accepts `-c`, such as `/bin/bash`. The default is `/bin/sh` for macOS and Linux. The plugin also configures the default `timeoutMs` (120,000), `maxOutputBytes` (50 KiB), and `maxOutputLines` (2,000). The process runs with the host's filesystem and network permissions.

An exited command returns `status: "exited"` and `exitCode`, including when the exit code is nonzero. A timed-out command returns `status: "timed-out"`. Both report combined `output` and a `truncated` flag. The preview keeps the tail within both configured limits. When output exceeds either limit, `fullOutputPath` points to the complete captured log until the plugin unloads. A log write failure reports `fullOutputError` and still returns the preview. Timeouts and cancellation close the process scope before the call settles.

Run `bun test test/workspace-tools` for integration checks through the public Tools API.
