# Headless 宿主示例

两个示例都让 Agent 调用一次 `sample_tests`，再让模型根据工具结果回答。模型和测试数据都在[本地模拟](Task.ts)，无需 API 密钥、网络服务或 DSH。示例中的「2 通过、1 失败」来自固定数据，不会执行仓库测试。

[registerTask](Task.ts) 注册示例工具和本地 Provider，返回 `Model.Ref`。两个宿主分别调用 `agents.create({ model })`，决定 Agent 的存活时间。连接关闭后，宿主仍可使用同一 Agent。

在仓库根目录安装依赖后运行。

```sh
bun examples/agent-headless/OneShot.ts
bun examples/agent-headless/LongLived.ts
bun examples/agent-headless/LongLived.ts --reject
```

## 一次性命令

[OneShot.ts](OneShot.ts) 在一个 Scope 内创建应用、Agent 和连接。先 `attach` 并启动事件读取，再提交任务。收到提交结果后，命令关闭自己拥有的 Agent，并等待事件读取结束，确保最后一段文本和回合终态都已处理。该示例无需安装权限插件。

```text
tool-queued sample_tests
tool-started sample_tests
tool-result success
Sample suite — 2 passed, 1 failed.
Turn completed
```

## 长驻应用

[LongLived.ts](LongLived.ts) 用一个外层 Scope 持有应用和 Agent，各个窗口有独立的连接。示例模拟三个窗口，用完后退出。

1. 第一个窗口提交同一任务，收到审批刷新信号时断开。工具仍在等待。
2. 第二个窗口用 `agents.get(sessionId)` 找回原 Agent。它从 `connection.approvals.initial` 找到本次调用，并在处理事件的同时答复。示例只模拟对这项内存测试的选择，默认允许一次，传入 `--reject` 可模拟拒绝。
3. 第三个窗口追问上次结果。模型从同一会话里的工具记录回答，工具不会再执行。允许时可看到 `Previous run — 2 passed, 1 failed.`，拒绝时可看到 `Previous run — Approval rejected for sample_tests`。

在真实宿主中，把 `decide` 接到受信任的审批界面，向用户展示请求的目标并等待明确选择。该示例每次只提交一个回合。多个提交并存时，按 `input-claimed` 中的提交 ID 找到所属回合，再匹配对应的 `turn-ended`。审批通知和工具事件的显示顺序可能不同。

## 验证

- `bun test test/agent/headless-examples.test.ts` 核对两种模式的回答、实际执行次数、会话与回合归属以及拒绝路径。
- `bun run pack:release` 在两个独立的临时项目中安装打包产物。精简项目确认无法解析权限包，然后运行一次性命令并检查类型。完整项目运行两种宿主的集成测试和类型检查。

更多接口见 [Headless 包说明](../../packages/agent-headless/README.md) 和[设计记录](../../docs/HEADLESS-PLAN.md)。
