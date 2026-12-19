# Official DSH Web App on ETSC

ETSC starts the published `dsh-base` and `dsh-web-app` bundles. The official Web App serves its own frontend and runs chat with the bundled DSH agent runtime. ETSC mounts the profile and supplies the host services. The official DSH Loader mounts the agent preset when the browser creates a session.

## Run the Web App

From the repository root, install the pinned bundles in `~/.local/share/etsc/dsh-web` with the same Bun PTY patch as SDK Minimal. Run this block again to upgrade an existing installation to `0.2.3-alpha.4`. The patch lets the official Bash tool start its persistent shell on macOS.

```sh
bun install --frozen-lockfile
mkdir -p "$HOME/.local/share/etsc/dsh-web"
cp examples/dsh-web/install/package.json "$HOME/.local/share/etsc/dsh-web/"
cp -R examples/dsh-sdk-minimal/install/patches "$HOME/.local/share/etsc/dsh-web/"
bun install --linker hoisted --cwd "$HOME/.local/share/etsc/dsh-web"
```

Set `DEEPSEEK_API_KEY` in the environment, then launch the server. Restart any Web process started before the patch was installed.

```sh
bun examples/dsh-web/Run.ts "$HOME/.local/share/etsc/dsh-web/package.json" --no-open --port 0
```

Open the signed `dsh web:` URL printed by the launcher. Send a message in the default workspace. Set `DEEPSEEK_BASE_URL` to use a compatible Messages endpoint.

The example uses the official Minimal agent preset and browser directory picker. The profile disables Node-specific PTC and HMR, and omits the model settings panel and onboarding dialog, which depend on writable DSH configuration.

## Repeat the browser smoke test

With Google Chrome installed, run the test against the same installation. It uses a local Messages endpoint and a temporary workspace and DSH home.

```sh
(cd "$HOME/.local/share/etsc/dsh-web" && bun add --linker hoisted --exact playwright-core@1.61.1)
bun test/compat/dsh/web.ts "$HOME/.local/share/etsc/dsh-web/package.json"
```

The test opens the signed URL, submits a message in the official UI, and checks that the persistent shell's result reaches the model and the reply appears. It reloads the page to check the conversation history.

## Run a native ETSC text turn

Use the same installation and set `DEEPSEEK_API_KEY`.

```sh
bun examples/dsh-web/RunNative.ts "$HOME/.local/share/etsc/dsh-web/package.json" --no-open --port 0
```

The native profile registers an ETSC-backed AgentFactory with the DSH Agent Registry. The official Web App and DSH session storage consume DSH messages and stream frames. ETSC runs each text turn through its AgentLoop and calls a Responses endpoint. Set `DEEPSEEK_BASE_URL` if you use a custom endpoint.

The Web plugin registers the ETSC route once. Each turn reads the current DSH selection and uses its model ID for both the request and the saved reply. If DSH has no selection, the plugin uses its configured default model. The DSH provider name stays in the session record.

Use the model menu to change the reasoning effort for the next turn. DeepSeek receives Low, High, and Max as `low`, `high`, and `max`. DSH `0.2.3-alpha.4` only offers Off for a DeepSeek model whose default effort is Off.

This example supports one text prompt at a time. It uses an empty native tool registry.

```sh
bun test/compat/dsh/web.ts "$HOME/.local/share/etsc/dsh-web/package.json" --native
```

The native smoke test holds the model stream open until the browser displays the first chunk. It reloads the page, verifies that the continuation includes the previous reply, and switches the reasoning effort to Max and Low while checking the values sent to the model.
