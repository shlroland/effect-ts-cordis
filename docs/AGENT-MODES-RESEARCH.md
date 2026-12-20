# P1 模式实验调研

2026-12-19，基线 `60ac5cf`。本文覆盖[模式实验需求](AGENT-FEATURE-PLAN.md#模式实验的后续需求)中的对照实验、Plan → Execute、Reviewer 和多 Agent。以下是离线探针和实施建议，尚未交付运行器。

**先让同一个任务在两种调度下跑通并能离线复核，再用同一套宿主代码做阶段交接和并行调研。** 沿用 [ADR 0004](adr/0004-one-agent-loop-driver.md) 的 Driver。每个阶段或子任务各自创建 Agent、Session 和插件图。首版只让执行者修改合成工作区，其他角色接收只读材料。

## 三个影响设计的实验

### 1. 长任务的逆序测试会阻塞串行调度

[Offline](../examples/long-task/Offline.ts#L124-L132) 强制开启 `reverseReads`。[任务夹具](../examples/long-task/Task.ts#L114-L136) 让第一项 config.ts 等待第二项 build-0.log 完成。把两项都设为独占时，第二项又等待第一项结束。这个条件只在改成串行的实验中出现，默认运行正常。

在原文模式下用离线模型执行四组。串行组仅在注册工具时撤掉 `parallelSafe`。每组独立临时目录，2 秒超时。下表统计 Session 中的工具事件。

| 调度     | 强制逆序 | 入队 / 启动 | 任务验收                  |
| -------- | -------- | ----------- | ------------------------- |
| 串行     | 开       | 2 / 1       | 超时，只有 config.ts 启动 |
| 串行     | 关       | 21 / 21     | 通过                      |
| 默认并行 | 开       | 21 / 21     | 通过                      |
| 默认并行 | 关       | 21 / 21     | 通过                      |

三组通过的任务均包含一次预期的检查失败和一次成功修改。单独给工具增加 5 ms 延迟后，关闭逆序等待时观测到的同时运行峰值分别为 1 和 2。首批只有两个读取，验证并发上限 4 另见[六个并行调用与独占屏障测试](../test/agent/agent-loop.test.ts#L544-L621)。四组都把 `currentRecords` 经 JSON 往返后传入 `projectSessionHistory`，与原 Session 的 history 深比较一致。这里仍使用随机工单号。实验验证调度可行性和历史投影，未复原文件系统或模型请求，也不能据此比较耗时和模型质量。

### 2. 更换 Session 能分开历史，角色能力还要单独配置

在同一 App 注册一个内存工具，两个 Agent 并发提交不同标记。两个 Session ID 不同，第二个历史里没有第一个标记，两个 Agent 都成功调用了该工具。另启空白 App 后工具列表为空。[Agents.create](../packages/agent-runtime/src/Agents.ts#L14-L37) 接收模型和限制等参数，原生循环每步从图内的 [Tools.snapshot](../packages/agent-runtime/src/Tools.ts#L435-L452) 同时取得模型声明和执行入口。内部的 `restrict` 没有暴露为原生 Agent 的参数。

再给三个独立 App 使用同一假模型，第一步都请求模拟 edit，第二步都回答 `{"ok":true}`。只有执行者注册此工具。规划者和审查者各有一次失败结果、零次启动，执行者实际调用一次。三者最终都返回了成功文本。把执行者的 `maxSteps` 改为 1 后，调用在入队前被拦下，回合失败。见[工具接纳与最后一步](../packages/agent-runtime/src/AgentLoop.ts#L219-L261)和[结束条件](../packages/agent-runtime/src/AgentLoop.ts#L326-L350)。

[工作区插件](../packages/workspace-tools/src/WorkspaceTools.ts#L25-L28) 会一起注册 read、write 和 edit，后两者使用同一个 edit 权限动作。规划者若使用该插件，应先显式拒绝所有动作，再仅允许指定范围的读取，同时拒绝工作区外的访问。规则按[最后一条匹配项](../packages/agent-permissions/src/Rules.ts#L28-L44)生效。无工具的 Reviewer 也应关闭隐式指令和 Skill 加载。

宿主要分别记录回合退出状态、禁止操作的尝试、产物校验和任务评分。工具失败的含义由任务判定。长任务的首次检查失败是必要证据，审查者请求写入则应判为角色违规。现有 [toolActivity](../examples/long-task/Task.ts#L43-L86) 写死了三种工具及参数校验，通用统计需使用本次运行实际声明的工具和 Schema。

### 3. 取消等待、取消执行和释放资源是三个动作

另一个探针让假模型阻塞。中断 `submission.await` 后仍有活动回合，中断 `agent.send` 后活动回合清空。三个子任务按并发 2 在同一插件图内分别结束 Scope 后，`Agents.list` 为 0，`SessionManager.list` 仍有 3 个会话。外层 `withOutput` 收到三份子任务文本。

- [Driver](../packages/agent-runtime/src/AgentLoopDriver.ts#L248-L272) 在 `send` 被中断时处理对应提交。需要分离提交和等待时，须处理排队撤回以及活动回合的 `cancelTurn(turnId)`，并等待清理。子任务显式重绑输出回调，防止正文或推理片段进入父输出。
- [SessionManager](../packages/agent-runtime/src/Session.ts#L575-L614) 持有已打开的 Session 及其 Scope。[权限缓存](../packages/agent-permissions/src/Permission.ts#L39-L79) 按 Session 保存在权限实例中。每个子任务关闭完整插件图，避免只销毁 Agent 后长期保留会话句柄和授权。

## 外部方案与取舍

| 参考                                                                                                                                                                                                                                                                                                              | 可借鉴的做法                                                 | 本项目首版取舍                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Pi [Plan Mode](https://github.com/earendil-works/pi/tree/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/examples/extensions/plan-mode) 与 [Subagent 示例](https://github.com/earendil-works/pi/tree/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/examples/extensions/subagent)  | 前者切换工具并提取编号步骤，后者用独立进程组合角色           | 采用独立上下文，交接用 Schema 校验。进程管理留给后续隔离后端              |
| [OpenCode Agents](https://opencode.ai/docs/agents/)                                                                                                                                                                                                                                                               | Reviewer 示例显式拒绝编辑与 Shell                            | 宿主按角色装配工具，并验证越权调用零副作用                                |
| DSH [spawn](https://github.com/deepseek-ai/deepseek-harness/tree/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/subagent/subagent-spawn-in-process) 与[结构化终态](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/subagent/subagent/src/structured.ts) | 空历史启动与继承历史可分开，结构化工具需等结果提交后才能采信 | 首版只启动空历史角色。先校验最终文本 JSON，避免工具中途提交后仍有同批操作 |
| [Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)                                                                                                                                                                                                                                   | 优先并行探索、分析等读取密集的任务，汇总结果                 | 先验证只读汇合和取消，禁止并行写同一目录                                  |
| [Inspect Eval Sets](https://inspect.aisi.org.uk/eval-sets.html)                                                                                                                                                                                                                                                   | 用独立日志目录识别一组实验及已完成工作                       | 对照组共享输入版本，每次重跑另建目录，未决的写入不自动重试                |

## 实施顺序与验收

### 第一批　离线对照与回放

建议在 `examples` 从 [Task](../examples/long-task/Task.ts) 和 [Offline](../examples/long-task/Offline.ts) 抽取宿主入口。先验证第二种任务能复用，再决定是否发包。每次运行的最小数据如下。

| 对象 | 必要内容                                                                                                                     |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| 任务 | 版本、输入、种子、初始文件清单及摘要、独立验收器。固定工单号与注入时点，调度对照的任务文本不指定并行                         |
| 变体 | 模式、模型引用、提示模板版本及摘要、工具与策略、调度、主模型与摘要窗口、步数、请求和时间限制                                 |
| 运行 | runId、基线提交、任务与变体、实际生效配置、阶段与 Session 对应关系、开始结束及终态                                           |
| 证据 | 原生日志、当前分支记录、主请求与摘要尝试、检查输出、文件差异、角色产物、分项得分。公开报告剔除凭据、原始提示、工具正文和推理 |

对照组从同一份初始数据复制独立目录，显式统一窗口，关闭逆序等待。只收紧已声明安全的工具，保留[原生独占屏障](../packages/agent-runtime/src/Tools.ts#L156-L195)。先比较串行和默认并行。现有 `original` 和其他模式的[默认窗口不同](../examples/long-task/Task.ts#L228-L243)，直接比较会混入窗口差异。

- 统计实际模型调用时区分主请求、重试、摘要及失败。一次 [PreStep](../packages/agent-runtime/src/AgentLoopEvents.ts#L52-L62) 可以对应多次尝试。参考 [Live](../examples/long-task/Live.ts#L15-L37) 在实际发送处限制请求次数和期限，缺失的用量记为未知。
- 在临时项目清理前把证据写入独立运行目录。回放只读导出的活动分支记录和评分证据。直接 [open](../packages/session-persistence-jsonl/src/JsonlSessionPersistence.ts#L77-L92) 原日志可能修复残尾，[resume](../packages/agent-runtime/src/Session.ts#L451-L476) 可能追加中断记录。恢复执行另走显式入口。
- 验收要求同种子离线重跑初始文件一致、得分可复核，单组失败不影响后续组。回放时原日志字节不变，模型和工具调用数均为零。保留 C7 的 18 组和 B4 的 6 组基线。真实模型的输出一致性不在此保证内。

### 第二批　规划、执行和独立审查

各阶段使用同一套 `Agents.create → send → 保存证据 → 关闭 Scope` 流程。沿用 [SystemPrompt](../packages/agent-runtime/src/SystemPrompt.ts) 装配角色指令。宿主在完整回合成功结束后用 Effect Schema 解码最终 JSON，拒绝未知字段、重复步骤、越界路径、超长内容和缺失证据。首版不在流式片段或工具回调里触发下一阶段。

| 角色     | 输入和可用能力                                                             | 交付与后续动作                                                                         |
| -------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Planner  | 原任务、基线版本、受限的只读材料。按需提供限定路径的 read 和 search        | 返回有序步骤、目标文件、验收条件。非法计划停止，执行者启动次数为零                     |
| Executor | 原任务、宿主校验后的计划、同一基线的独立副本。按宿主策略开放编辑和固定检查 | 提交步骤结果。宿主实际核对差异、检查退出状态及输出，冻结审查材料                       |
| Reviewer | 原任务、验收条件、基线和变更快照、宿主采集的检查证据。首版可不注册工具     | 返回通过、要求修改或证据不足，以及含位置、影响和依据的问题清单。只报告一次，不自动修复 |

每次交接将 `runId / stage / sessionId / turnId / artifactId` 和基线版本写入实验日志。失败、超限、取消或无效产物均停止推进。执行中断且副作用未知时，先检查工作区，避免重复执行。

计划中的路径和命令只作建议。宿主保留权限上限，角色只能进一步收紧。Reviewer 不接收执行者完整历史、推理或自评。若证据缺失、检查失败、快照过期、出现禁止操作或产物无效，宿主不得根据模型的通过结论放行。审查可以独立消费已有变更包，便于在同一份变更上比较有无 Reviewer。

对照规划效果时，用同一任务比较直接执行与先规划再执行，保持全流程请求和时间上限一致，计入规划消耗。验收审查能力时，固定同一任务的正确修改和刻意植入错误的修改，分别记录误报与漏报。分别验证有效计划只交接一次、坏计划零写入、伪造 edit 或 shell 零启动、执行者私有标记不进入审查请求、缺失检查不能通过、审查取消后无下一轮。离线模型可验证流程与拒绝规则，真实缺陷识别率需另建带标注的样本集。

### 第三批　一次性只读并行调研

第一批的独立运行与证据格式稳定后，本批可与第二批并行。首轮由宿主提交固定清单，建议深度 1、并发 2，明确子任务总数和输出大小上限。每个子任务独立创建插件图、Session 和 Scope，使用独立材料副本或不可变快照。默认拒绝，按需开放有限只读工具，禁用 Shell、写入、外部扩展和递归派工。

- 运行前固定 taskId、角色、模型、工具、超时和步数。工具批次的四个许可不限制子 Agent 数。`maxSteps` 包含最终回答，`maxOutputTokens` 只限制单次请求。共享的请求总额需要在每次尝试前原子扣减，覆盖摘要和重试。
- 每个子任务按 taskId 记录 Session、终态、有限长度的结论、证据引用和用量。按输入顺序一次返回，保留失败、超时和取消。父任务取消时停止派发，关闭在途任务并等待审批、工具和会话资源释放。未启动项也要有明确状态。
- 验收用三个任务、两个并发位，故意让第二项先完成并让一项失败。检查返回顺序、峰值、兄弟结果和重复终态。另在两项运行且一项排队时取消，断言排队项零启动、审批清空、输出不串流、子图释放、会话授权不串用。

**与执行环境的依赖。** 本次探针的基线 `60ac5cf` 尚无 Environment。后续 [E0–E5](ENVIRONMENT-PLAN.md#e5-综合验收结果) 已验证工作区绑定与释放，[原生沙箱初测](SANDBOX-REUSE-RESEARCH.md)尚未覆盖 ETSC 集成。独立插件图可以分开注册表，指向相同目录的 Local 仍共享文件。[文件修改锁](../packages/workspace-tools/src/mutation/FileMutation.ts#L14-L24) 在每次构造时创建。合成任务与只读快照可以先做。开放真实并行写入前，需要验证工作区隔离、权限目标与实际执行一致、隐式读取、冲突处理和清理。仅配置 cwd 或工具白名单不能提供系统级隔离。

## 离线复核

在仓库根目录运行以下命令。第一条覆盖已有行为，基线上共 16 个文件、106 项通过。第二条为本次调度探针，串行且强制逆序的一组预期超时。若机器负载较高，可增大超时以复核其他三组。

```sh
bun --no-env-file test test/agent/{agent-loop,tools,agents,headless-approvals,headless,session-persistence,session,long-task*,catalog-task,permissions,tool-approval,reserve-task,step-budget}.test.ts
```

```sh
bun --no-env-file -e '
import assert from "node:assert/strict"
import { Effect, Exit } from "effect"
import { layer } from "@etsc/loader"
import { projectSessionHistory } from "@etsc/agent-runtime"
import { fixture, openTask, task, toolActivity } from "./examples/long-task/Task.ts"
import { offline } from "./examples/long-task/Offline.ts"

for (const serial of [true, false]) for (const reverseReads of [true, false]) {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const base = yield* fixture()
    const project = { ...base, register: (tools, reverse) => base.register({
      ...tools, register: t => tools.register(serial ? { ...t, parallelSafe: false } : t)
    }, reverse) }
    const model = offline()
    const { agent } = yield* openTask(project, model.provider, { mode: "original", reverseReads })
    const exit = yield* Effect.exit(agent.send(task).pipe(Effect.timeout("2 seconds")))
    const records = yield* agent.session.currentRecords
    const copy = JSON.parse(JSON.stringify(records))
    assert.deepEqual(yield* projectSessionHistory(copy), yield* agent.session.history)
    const grade = yield* project.grade(Exit.isSuccess(exit) ? exit.value : "")
    const { queued, started } = toolActivity(records)
    console.log({ serial, reverseReads, queued, started, passed: grade.success,
      error: Exit.isFailure(exit) ? String(exit.cause) : undefined })
  })).pipe(Effect.provide(layer)))
}'
```
