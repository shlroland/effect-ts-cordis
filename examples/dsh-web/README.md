# Official DSH Web App on ETSC

ETSC starts the published `dsh-base` and `dsh-web-app` bundles and manages plugin lifecycles. DSH serves the official WebUI and provides the session presets through its Loader.

## Native plugin demo

Run this from the repository root with Bun and Node.js 25 (tested with 25.6.1). The launcher uses Node's TypeScript transform flag so DSH can use its official Node PTC runtime. The demo installs both DSH bundles at `0.3.0-rc.4` in [demo](demo/package.json), independently of the Bun examples below.

```sh
bun install --frozen-lockfile
bun run demo:dsh:install
bun run demo:dsh
```

DSH opens its signed login URL in the default browser. For manual startup use `bun run demo:dsh --no-open --port 0` and open the URL printed after `dsh web`. By default the demo stores its data under `~/.local/share/etsc/dsh-web-demo/home`. Override it with `DSH_HOME`.

1. In the top bar, select **查看原生插件**. The panel shows the ETSC instance name, ID, status and start time.
2. Select **运行 Ping**, reload the page and run it again. The server-side count advances on the same instance. Restarting the host creates a fresh counter. Ping needs no model key.
3. Expand **查看插件源码** to see [Ping.ts](demo/Ping.ts). It uses `Plugin.effect`, `Instance.Current` and an Effect `Ref`. The [Web panel plugin](demo/Runtime.ts) consumes that service, subscribes to DSH's index injection event and registers authenticated routes scoped to its lifetime.
4. Inspect the five DSH presets and their active plugin instances. These tabs only inspect the configuration. Use DSH's own selector in a new session to switch presets. `cordis` is a DSH preset name. The host stays ETSC.

[RunDemo.ts](RunDemo.ts) passes the native graph to `bootDsh` through its catalog. The [profile](demo/cordis.patch.yml) retains the DSH AgentLoop and the shipped Standard, Chat, PTC, Minimal and Cordis compositions, including platform-specific enablement. Standard is the default. The demo keeps Computer Use off by default. ETSC owns the host profile, so the demo disables DSH HMR and model-settings onboarding and uses the browser directory picker.

Set `DEEPSEEK_API_KEY` in the environment or the repository's `.env` for model-backed chat. The browser smoke test uses Chrome, a local model fixture and a temporary workspace. It checks the native plugin across a reload, Standard tools, a real shell result and conversation history.

```sh
bun test/compat/dsh/web.ts examples/dsh-web/demo/package.json --demo
```

## Run the Minimal preset under Bun

From the repository root, install the pinned bundles in `~/.local/share/etsc/dsh-web` with the same Bun PTY patch as SDK Minimal. Run this block again to upgrade an existing installation to `0.3.0-rc.4`. The patch lets the official Bash tool start its persistent shell on macOS.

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

The example uses the official Minimal agent preset and browser directory picker. The profile disables HMR, Node-specific PTC and the Computer Use modules that import it, and omits the model settings panel and onboarding dialog, which depend on writable DSH configuration.

## Repeat the browser smoke test

With Google Chrome installed, run the test against the same installation. It uses a local Messages endpoint and a temporary workspace and DSH home.

```sh
(cd "$HOME/.local/share/etsc/dsh-web" && bun add --linker hoisted --exact playwright-core@1.66.1)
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

Use the model menu to change the reasoning effort for the next turn. DeepSeek receives Low, High, and Max as `low`, `high`, and `max`. DSH `0.3.0-rc.4` only offers Off for a DeepSeek model whose default effort is Off.

This example supports one text prompt at a time. It uses an empty native tool registry.

```sh
bun test/compat/dsh/web.ts "$HOME/.local/share/etsc/dsh-web/package.json" --native
```

The native smoke test holds the model stream open until the browser displays the first chunk. It reloads the page, verifies that the continuation includes the previous reply, and switches the reasoning effort to Max and Low while checking the values sent to the model.
