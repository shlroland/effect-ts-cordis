# Official DSH SDK on ETSC

This example loads the published `dsh-base` and `dsh-sdk-app` bundles. The original `sdk-app-startup` plugin parses the SDK arguments and starts the lifecycle for the original stdio JSON-RPC server.

From the repository root, install the bundles and run the SDK smoke test.

```sh
sdk_install_dir="$(mktemp -d)"
(cd "$sdk_install_dir" && bun add --linker hoisted --exact @deepseek-ai/dsh-base@0.2.3-alpha.4 @deepseek-ai/dsh-sdk-app@0.2.3-alpha.4)
bun test/compat/dsh/sdk-minimal.ts "$sdk_install_dir/package.json" sdk
```

The smoke test exercises help, JSON-RPC initialization, a shell tool call, shutdown, and Session recovery in a new process. It uses a local Messages endpoint and a temporary DSH home.

To verify with a real model, make `DEEPSEEK_API_KEY` available in the environment or repository `.env`, then run:

```sh
bun test/compat/dsh/sdk-minimal.ts "$sdk_install_dir/package.json" sdk --live
```

The live test defaults to DeepSeek's official endpoint and `deepseek-flash`. Set `DEEPSEEK_BASE_URL` for a compatible Anthropic Messages endpoint base URL and `DEEPSEEK_MODEL` to select a model. The test checks that the shell returns a random marker and that the real model recalls it after restarting the SDK process.

To run with an SDK client, set `DEEPSEEK_API_KEY` and launch the example from the client's desired working directory.

```sh
bun examples/dsh-sdk/Run.ts "$sdk_install_dir/package.json"
```

The launcher applies the bundle patches, the profile patch, `$DSH_HOME/cordis.patch.yml`, then any leading `--patch <file>` options in order. The local profile patch disables the optional Node `ptc-runtime` because Bun lacks `node:module.stripTypeScriptTypes`. With Bun's isolated linker, add `@deepseek-ai/dsh-agent-preset@0.2.3-alpha.4` directly to the installation so that the SDK bundle's `createRequire(baseUrl)` expression can locate its packaged skills.
