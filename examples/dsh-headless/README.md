# Official DSH Headless on ETSC

This example starts the published DSH Base and Headless bundles on the ETSC host. Its local profile patch disables the optional Node programmatic tool runtime, which imports `node:module.stripTypeScriptTypes` while the example runs on Bun.

From the repository root, install the two bundles and run the smoke test.

```sh
headless_install_dir="$(mktemp -d)"
(cd "$headless_install_dir" && bun add --exact @deepseek-ai/dsh-base@0.2.3-alpha.2 @deepseek-ai/dsh-headless@0.2.3-alpha.2)
bun test/compat/dsh/headless.ts "$headless_install_dir/package.json"
```

The smoke test runs the original CLI help and a JSON task with an additional directory argument. It uses a local Messages endpoint and temporary profile state.

To run a task against DeepSeek, set `DEEPSEEK_API_KEY` and pass the task to the launcher. The default model is `deepseek-flash`.

```sh
bun examples/dsh-headless/Run.ts "$headless_install_dir/package.json" "Reply with hello"
```
