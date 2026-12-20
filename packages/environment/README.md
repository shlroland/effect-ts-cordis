# @etsc/environment

An Environment binds file access and process execution to one provider for the lifetime of a plugin instance. Local uses the host's permissions. It provides **no sandbox isolation**. See [workspace bindings](../workspace-tools/README.md#binding-file-and-process-tools-to-an-environment).

## Local

```toml
[[plugins]]
id = "environment"
name = "@etsc/environment"
config = { required = ["merged", "split"] }
```

For direct composition, launch `environmentPlugin()` from `@etsc/environment` with Effect FileSystem and Path. Include ChildProcessSpawner for commands. The Bun profile loader supplies these services. Retrieve `Environment` through the registry or declare it as a plugin dependency.

```ts
import { App } from "@etsc/core"
import { Environment, environmentPlugin } from "@etsc/environment"
import { Effect, Stream } from "effect"

const example = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(environmentPlugin({ required: ["merged"] }))
  const env = yield* app.registry.get(Environment)
  const child = yield* env.spawn({ command: "git", args: ["status", "--short"], cwd: "/project", output: "merged" })
  if (child.output.mode === "merged") {
    return yield* Effect.all([
      child.exitCode,
      child.output.all.pipe(Stream.decodeText(), Stream.mkString)
    ], { concurrency: "unbounded" })
  }
}))
```

Use a separate scope per open file or running command. Read into bounded byte buffers until read returns zero. Drain both split streams concurrently. For large output, process chunks incrementally. Nonzero exit codes are values. Local signal termination is reported through the Effect platform error channel. Repeated cancellation shares one result.

## External providers

Supply a Provider from a trusted host plugin. A profile with `config = { provider = "external", id = "project-a" }` requires the EnvironmentProvider service. Without that dependency the binding remains unavailable. The id selects a target within the provider.

```ts
import { Plugin } from "@etsc/core"
import { externalEnvironmentPlugin, type Provider, providerPlugin } from "@etsc/environment"

export const project = (provider: Provider) =>
  externalEnvironmentPlugin("project-a", ["split"]).pipe(Plugin.provide(providerPlugin(provider)))
```

- Implement acquire with scoped cleanup for each resource. Release connections on scope close. Destroy only instances owned by the binding. The provider must enforce its own cleanup deadlines and handle uncertain remote state.
- Provide target path rules, files.stat and files.open. Process support is optional. Advertise supported output modes and return the requested streams. The spawn scope owns the process even when the caller never invokes cancel.
- Set `Driver.sharesHostPaths` only if the target can access host temporary logs at their original absolute paths and those paths may be disclosed to the model. Local enables this. Omit the flag for remote or isolated filesystems.
- Report a lost acknowledgement with an EnvironmentError carrying reason UnknownOutcome and the supplied operationId. The binding never retries a command. Remote recovery, protocol design and isolation enforcement remain provider responsibilities.
- Reacquiring the same id creates a fresh bindingId. Never transfer pending approvals or cached grants across bindings. The Environment service alone does not install a permission policy.
- `awaitClosed` completes as binding teardown starts. Workspace tool registrations use it to interrupt approval waits and in-flight calls. Providers still own the cleanup of every acquired resource.

## File mutations

Workspace plugins require the optional `files.workspace` capability. Provide realPath and lstat on the same namespace as stat and open. Return original bytes from snapshot and implement commit at the target. A replacement with expected bytes must report Conflict on stale content. Refuse non-regular targets and clean up staging on failure. Keep all operations in the selected environment. The binding never replays a failed commit.

Local serializes commits per driver, stages in the destination directory, preserves existing permission bits and publishes via rename. Its content check does not provide cross-process compare-and-swap or protection against hostile path changes.

## Instructions and Skill discovery

Workspace instructions and Skills also require `files.readDirectoryEntries`. Return bare child names and entry types. Report symbolic links as links. Skill discovery and loading also require `files.openNoFollow`, a scoped read-only open that rejects symbolic links at the final path component. Local delegates to the platform implementation. Backends enforce their filesystem boundaries, including resolution of parent directories.

Make personal Skill directories available inside the target environment through the provider. Configure the target path with `skillsPlugin({ directories: ["/mnt/skills"] })`.
