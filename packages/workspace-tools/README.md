# Workspace tools

Native Effect tools registered with `@etsc/agent-runtime` Tools. Provides UTF-8 `read`, `write`, and `edit`, plus an optional `shell` tool.

```ts
import { toolsPlugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { workspaceToolsPlugin } from "@etsc/workspace-tools"

const graph = workspaceToolsPlugin({ cwd: "/absolute/workspace" }).pipe(
  Plugin.provide(toolsPlugin())
)
```

Launch the graph with `App.launch` in a Scope, supplying Effect `FileSystem` and `Path` services. Alternatively, load this package as a profile entry with `config.cwd` set to an absolute directory. Tools disappear when the plugin unloads.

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

## Shell

Enable `shellToolsPlugin({ cwd })` alongside the file tools, or add `@etsc/workspace-tools/shell` as a profile entry with `config.cwd` set to an absolute directory. Hosts using `App.launch` directly supply Effect `Path` and `ChildProcessSpawner`. The Bun profile loader supplies both.

`shell({ command, timeoutMs? })` runs an approved command in the configured `cwd`. The host can set an absolute `shellPath` for a shell that accepts `-c`, such as `/bin/bash`. The default is `/bin/sh` for macOS and Linux. The plugin also configures the default `timeoutMs` (120,000), `maxOutputBytes` (50 KiB), and `maxOutputLines` (2,000). The process runs with the host's filesystem and network permissions.

An exited command returns `status: "exited"` and `exitCode`, including when the exit code is nonzero. A timed-out command returns `status: "timed-out"`. Both report combined `output` and a `truncated` flag. The preview keeps the tail within both configured limits. When output exceeds either limit, `fullOutputPath` points to the complete captured log until the plugin unloads. A log write failure reports `fullOutputError` and still returns the preview. Timeouts and cancellation close the process scope before the call settles.

Run `bun test test/workspace-tools` for integration checks through the public Tools API.
