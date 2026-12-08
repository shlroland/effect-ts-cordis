# Official DSH SDK Minimal on ETSC

This example loads `@deepseek-ai/dsh-sdk-minimal@0.2.3-alpha.2` from an external installation. ETSC reads the published bundle patch and supplies the host services the DSH SDK startup, stdio server, and package inventory consume.

From the repository root, copy the example's install manifest and its Bun patch into a separate directory.

```sh
sdk_install_dir="$(mktemp -d)"
cp -R examples/dsh-sdk-minimal/install/. "$sdk_install_dir/"
bun install --cwd "$sdk_install_dir"
bun test/compat/dsh/sdk-minimal.ts "$sdk_install_dir/package.json"
```

The smoke test uses a local Messages endpoint and temporary directories. It initializes the SDK server, runs the bundle's persistent shell tool, checks the tool result returned to the model, shuts down, and prompts the saved Session from a fresh process. It also checks shutdown on SDK stdin EOF.

The versioned patch selects Bun's native PTY on macOS to avoid the `node-pty` startup failure. DSH's subprocess provider still owns foreground-group signaling and cleanup. The patched provider uses `node-pty` on other runtimes and platforms. On macOS, this probe checks that the shell retains state, honors resize and SIGINT, delivers its final output, and releases its background jobs on disposal.

```sh
bun test/compat/dsh/sdk-pty.ts "$sdk_install_dir/package.json"
```

To serve an SDK client, run the following command with the client's desired working directory and configure `DEEPSEEK_API_KEY` and `DSH_HOME` in the process environment.

```sh
bun examples/dsh-sdk-minimal/Run.ts "$sdk_install_dir/package.json"
```
