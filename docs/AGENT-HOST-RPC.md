# Agent 宿主、二进制分发与双向 RPC

2026-12-20 · 调研与设计提案。基于本机工作树（HEAD `b94aa33`）、macOS x86_64、Bun `1.5.0+9749a871a`、Effect `4.1.4` 和 Native Shell（NSH）`0.10.0`。仓库的 [packageManager](../package.json) 当时仍指定 Bun 1.4.4。

**建议先让桌面工作台通过一对子进程管道调用 ETSC，同一连接支持 ETSC 回调工作台。** 需要任务跨窗口、跨进程存活时，再把 Agent 的所有权移到独立服务。第三方客户端可通过 ACP 接入，跨产品工具发现保留 MCP。本文中的新包、命令名和远程方法均为候选设计。临时实验验证了传输和构建，未交付生产 SDK、CLI 或后台服务。

## 1. 现有边界与对外入口

[单一 Driver](adr/0004-one-agent-loop-driver.md) 管理回合和 Inbox，Session 持有已提交历史。[宿主](adr/0007-headless-connections.md) 创建、恢复、查找和释放 Agent。[Headless](HEADLESS-PLAN.md) 为每个受信任的进程内连接提供快照、事件、可选审批及去重位置。宿主直接调用 Agent 的提交、插话和取消接口。

| 使用场景               | 入口与约束                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 进程内 SDK、一次性命令 | 只取最终答复可用 `agent.send`。[终端](../examples/chatbot/Terminal.ts) 使用 `withOutput`。要完整观察过程，像 [OneShot](../examples/agent-headless/OneShot.ts) 一样先 `attach` 再提交，退出前排空事件    |
| 长驻宿主、TUI、GUI     | 复用 Agent 控制与 Headless 订阅。[LongLived](../examples/agent-headless/LongLived.ts) 演示断开、重新接入和审批。窗口关闭只释放自己的订阅，宿主决定任务是否继续                                          |
| 第一方跨进程 SDK       | 拟以共享 Schema 和双向 Effect RPC 提供命令、事件流与工作台回调。远程每个请求要校验身份与范围                                                                                                            |
| 第三方 ACP、Web        | 拟分别适配 ACP stdio 和 HTTP/SSE。现有 [ACP](../examples/dsh-acp/README.md)、[SDK](../examples/dsh-sdk/README.md)、[Web](../examples/dsh-web/README.md) 示例加载 DSH 组件，尚无统一的原生 ETSC 协议出口 |

不要求所有入口都经过 Headless。Runtime 不依赖界面或传输层。模型选择遵循 [Model.Ref](adr/0009-model-reference.md)，原生 Agent 在创建时捕获选择，不能据此承诺任意会话中途切换模型。

## 2. Bun 1.5.0 构建记录

在仓库根目录安装依赖后可复测两个版本。用临时目录避免读到工作树中的依赖或预加载配置。

```sh
out=$(mktemp -d)
bun build --compile examples/agent-headless/OneShot.ts --outfile "$out/one-shot"
bun compile examples/agent-headless/OneShot.ts --outfile "$out/one-shot-aot"
(
  cd "$out" || exit 1
  for exe in one-shot one-shot-aot; do
    env -i PATH=/usr/bin:/bin HOME="$PWD" "./$exe" || exit 1
  done
)
```

| 入口                                            | 结果                                                                                     |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `bun build --compile`                           | 约 144 MiB，内嵌运行时和打包后的 JS                                                      |
| `bun compile`（即 `bun build --compile --aot`） | 约 71 MiB，实验性 AOT，仍含运行时                                                        |
| `examples/minimal-app/Run.ts`                   | 默认 AOT 拒绝导入构建后新增的插件。启用磁盘加载后，TOML profile 的 TS、JS 两个插件均激活 |

两份 OneShot 程序均为 Mach-O x86_64，在仓库外、PATH 无 Bun 时退出码为 0。`2 passed, 1 failed` 是[模拟工具的固定输出](../examples/agent-headless/Task.ts)，随后应看到 `Turn completed`。体积仅代表该示例，未测真实模型、启动性能、其他平台或签名分发。见 [Bun 1.5 发布说明](https://bun.com/blog/bun-v1.5)。

### 两种容易混淆的插件

1. **构建期依赖推导。** [自动推导示例](../examples/bun-plugin/Run.ts) 直接 AOT 后在启动时抛出 `InvalidRequirement`。本次把转换与 AOT 合在一次构建里，类型检查又在转换后的三参调用上报错。可先按 [Bun 插件说明](../packages/bun-plugin/README.md) 对原始 TS 单独做类型检查，再用 `Bun.build` 显式转换并打包成 JS，最后编译 JS。实测输出 `Hello, Cordis!`。
2. **运行期扩展。** [Loader](../packages/loader/src/ModuleCache.ts) 通过动态 `import()` 读取模块。实验先编译宿主，再在外部 profile 下创建两个包，各自的 `package.json` 指向带类型的 TS 或普通 JS 入口，均导出 `plugin`。外部依赖通过链接解析到工作区的 `@etsc/core` 和 Effect。构建时出现 `TS100093`，提示 `require.cache` 不列出编入二进制的模块。外部插件首次激活已验证，缓存失效、卸载和热重载仍需单独测试。

复测构建期转换可沿用上面的 `out`。

```sh
OUT="$out" bun -e '
  import { makeRequirements } from "@etsc/bun-plugin/build"
  await Bun.build({
    entrypoints: ["./examples/bun-plugin/Run.ts"],
    target: "bun",
    plugins: [makeRequirements(process.cwd() + "/examples")],
    outdir: process.env.OUT + "/stage"
  })'
bun compile "$out/stage/Run.js" --outfile "$out/greet"
"$out/greet"
```

需要受信任的外部扩展时，可用下列命令构建宿主。运行时将 profile 目录作为第一个参数传入。

```sh
bun compile --aot-allow-code-from-disk examples/minimal-app/Run.ts --outfile "$out/host"
"$out/host" "$PWD/examples/minimal-app"
```

上述空 profile 只验证启动。动态加载还需要外部 profile、插件及其依赖。使用自动推导的外部包应在发布前完成转换。允许执行磁盘代码的插件拥有宿主进程权限，工具审批无法隔离插件初始化代码。固定插件分发可保持默认限制。

## 3. 一条连接上的两组调用

以打开报告为例，工作台发起 `Submit`，ETSC 执行工具时调用 `OpenArtifact`，工作台返回视图标识，工具取得结果后继续。正式协议应分开处理入队回执与完成事件，避免一个长请求承担整个回合。

```text
工作台                                      ETSC 宿主
Agent RpcClient    ───── AgentRpc ───────→ Agent RpcServer
Workbench RpcServer ←── WorkbenchRpc ───── Workbench RpcClient
                 同一对 stdin / stdout，NDJSON
```

- **AgentRpc** 可提供创建和恢复会话、订阅、提交、按 turnId 插话或取消、修改队列、查询待审批、提交决策。压缩、回退、插件管理按实际安装能力开放。
- **WorkbenchRpc** 可提供打开产物、文件、差异、浏览器和终端、询问用户、申请创建或委派任务。建议用 Workbench 命名，避免混淆既有的 [Workspace](../packages/workspace-tools/src/workspace/Workspace.ts) 文件工作区服务。
- **审批** 沿用 [Permission 与 Approval](adr/0006-tool-permissions.md)。通知只提示刷新，按授权连接和会话获取当前待办并答复。关闭弹窗、超时、断线和迟到响应都不能被当作批准。

### Effect 4.1.4 实现依据

可在安装后的 `node_modules/effect/src` 对照下列源码。RPC API 标记为 unstable，升级后应重跑互操作测试。

| 源码位置                                                        | 需要核对的行为                                                                                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rpc/RpcServer.ts` 的 `makeProtocolStdio`、`layerProtocolStdio` | 普通服务端可配 `BunStdio.layer` 和 `RpcSerialization.layerNdjson`。4.1.4 这里的 Layer 是常量，[4.2 改为函数](https://effect.website/blog/releases/effect/42) |
| `rpc/RpcMessage.ts` 的 `RequestEncoded`、`FromServerEncoded`    | 协议可表达反向请求。通知无需答复，流式返回也不等于主动请求                                                                                                   |
| `rpc/RpcClient.ts`、`rpc/RpcServer.ts` 的 `Protocol.make`       | 客户端需要适配子进程管道。默认收发循环不会自动为对端注册反向处理器                                                                                           |
| `ai/McpServer.ts` 的 `reverseProtocol`、`reverseRequestClients` | Effect 自带 MCP 实现为对端创建反向 Client，按连接和请求关联答复，取消时清理等待者                                                                            |

两端各建一个 Client 和一个 Server。每条连接只有一个读取循环和串行写入路径，stdout 只发协议帧，日志走 stderr。原型把 `Request / Ack / Interrupt / Ping / Eof` 分给本端 Server，把 `Exit / Chunk / Defect / Pong` 分给本端 Client。按连接、方向和请求 ID 关联，接收循环不能阻塞等待反向业务完成。生产实现还需校验帧、限制大小与队列、处理取消、超时和断线，显式拒绝未知方法。

### 本机原型结果

- NSH 桌面 TSX 通过内置 `process.spawn` 以 `stdin: "pipe"`、`lines: true` 启动 Bun AOT 子进程。需要在清单授权 `capabilities.process.execute`。NSH 去掉行尾，交给 NDJSON 解码时补回换行。无需新增 Rust 扩展或监听端口。
- 普通 RPC 返回“你好 yijo”，另一方法流式返回 A、B、C。双向实验中同时提交报告和表格，模拟打开表格先返回，报告后返回。原调用按提交顺序取得 `completed:view-报告` 与 `completed:view-表格`。实验刻意让 Submit 等待回调，以证明双向关联。
- 临时工程通过 `nsh check`、`nsh test --target macos` 的 Debug 和 Release 验证。默认无头宿主报 `process is available on desktop hosts`。未保留临时工程，未接真实 UI 工具、Agent 或生产鉴权。NSH 0.10.0 的 stdin 待写上限为 1 MiB，不能无限排队。

## 4. 连接、能力与恢复

1. 握手协商协议版本、方法和能力。以服务端验证过的连接、项目、会话及窗口归属选择目标，多个窗口间不得仅凭模型提供的 ID 路由。保留工具发现需求时，用 [MCP](https://modelcontextprotocol.io/specification/latest/server/tools) 适配相同的工作台服务。既有 [MCP Tools](MCP-TOOLS-PLAN.md) 负责 ETSC 消费 MCP 工具。
2. 可按连接 Scope 注册工作台服务与工具，通过 [Registry](adr/0003-registry-owns-service-bindings.md)、Realm 和工具作用域隔离。执行前重新检查能力；连接失效时撤销注册并结束等待，依赖服务的 Instance 按现有生命周期卸载。重连要重新协商，不能沿用旧授权。
3. 每次订阅先接入再取快照，按 Driver 版本和 Session 位置去重。保留 [EventFeed](../packages/event/README.md) 的独立有界缓冲。溢出或事件缺口触发重新接入，快照覆盖不到的未提交文本不保证重放。服务重启只恢复已持久化记录，内存 Inbox 和审批不自动恢复。
4. 区分取消请求、关订阅、取消回合和销毁 Agent。私有子进程可以约定 stdin EOF 后清理退出。需要关窗后继续工作时由独立服务持有 Agent，另选带身份校验的 Unix Socket 或 WebSocket 供重新接入。只有拥有该进程的宿主才能决定停服。

## 5. 建议实施顺序

- [ ] 固化临时测试，覆盖双向并发同号、流式 ACK、嵌套调用、取消、管道关闭、过载、伪造来源、跨会话迟到回包。把平台无关的协议和传输分开，可先用模块验证 `rpc-duplex`、`agent-protocol`、`workbench-protocol` 的边界。
- [ ] 以 `agent-client`、`agent-server` 和工作台能力代理接通一个真实 Agent、一个模拟模型及打开产物的完整路径。共享包仅依赖跨平台接口，NSH 和 Bun 分别提供平台 Layer。
- [ ] 建立 CLI 构建与安装验证。候选命令为 `etsc run`、`etsc rpc`、`etsc acp`。原生 ACP 适配器应独立测试认证、模型、审批和取消。TUI、Web 与插件管理按产品需要后续接入。
- [ ] 验证独立服务的启动竞争、健康检查、重连、权限和升级。候选 `etsc serve --service` 供常驻使用。若另设 `serve --stdio`，应明确它是启动并托管 HTTP 服务还是直接承载 RPC，避免一个参数有两种含义。
