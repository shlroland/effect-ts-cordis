# Official DSH ACP on ETSC

This example loads the `dsh-base` and `dsh-acp-app` bundles. The original ACP server uses stdin and stdout for newline-delimited JSON-RPC. ETSC logs go to stderr.

## Run the smoke test

From the repository root, install the official bundles in a separate directory and pass its `package.json` to the test.

```sh
bun install --frozen-lockfile
acp_install_dir="$(mktemp -d)"
(cd "$acp_install_dir" && bun add --linker hoisted --exact @deepseek-ai/dsh-base@0.2.3-alpha.4 @deepseek-ai/dsh-acp-app@0.2.3-alpha.4)
bun test/compat/dsh/acp.ts "$acp_install_dir/package.json"
```

The official ACP SDK checks startup, tool and message updates, session recovery after a restart, cancellation during a model request, and clean exit on stdin EOF. The test uses a local Messages endpoint and a temporary DSH home.

## Connect an ACP client

Set `DEEPSEEK_API_KEY` in the client environment and configure this command as its stdio agent. Use absolute paths if the client launches the agent from another working directory.

```sh
bun examples/dsh-acp/Run.ts "$acp_install_dir/package.json"
```

The bundle defaults to `deepseek-official` and `deepseek-v4-flash`. Set `DEEPSEEK_BASE_URL` to use a compatible Messages endpoint. Pass a leading `--patch <file>` to override the ACP row's provider or model. The profile patch disables the optional PTC runtime because it uses a Node API Bun lacks.
