# Official DSH SDK Minimal on ETSC

This example loads `@deepseek-ai/dsh-sdk-minimal@0.2.3-alpha.2` from an external installation. ETSC reads the published bundle patch and supplies the host services the DSH SDK startup, stdio server, and package inventory consume.

From the repository root, install the bundle and run the SDK smoke test.

```sh
sdk_install_dir="$(mktemp -d)"
(cd "$sdk_install_dir" && bun add --exact @deepseek-ai/dsh-sdk-minimal@0.2.3-alpha.2)
bun test/compat/dsh/sdk-minimal.ts "$sdk_install_dir/package.json"
```

The smoke test uses a local Messages endpoint and temporary directories. It initializes the SDK server, runs the bundle's persistent shell tool, checks the tool result returned to the model, shuts down, and prompts the saved Session from a fresh process. It also checks shutdown on SDK stdin EOF.

To serve an SDK client, run the following command with the client's desired working directory and configure `DEEPSEEK_API_KEY` and `DSH_HOME` in the process environment.

```sh
bun examples/dsh-sdk-minimal/Run.ts "$sdk_install_dir/package.json"
```
