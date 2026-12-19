# 长任务验证

在仓库根目录运行 `bun examples/long-task/Offline.ts`。默认离线，分别运行大窗口原文、受限窗口裁剪、受限窗口裁剪加回合内摘要。每次建立独立临时项目和 JSONL 会话，结束时清理。

任务要求按构建日志修复配置，并继续检查剩余分片。工单号每次随机生成，位于第一份日志中段。第一次模型响应后，宿主通过 `steer` 更新报告要求。验收同时核对文件差异、编辑次数、检查先后顺序、日志覆盖、工单号和回复格式。文件修改和读取使用原生工具。示例对模型只开放生成的文件和固定检查，读取结果只返回文本，使其能走 C2 字符串预览路径。检查通过与否由宿主比对配置文件，不执行模型生成的代码。

## 真实模型

这条命令会向已配置的 DeepSeek Responses 服务发送生成的任务内容，产生 API 费用。

```sh
bun examples/long-task/Live.ts --live
```

复用 [Chatbot 的模型配置](../chatbot/README.md)，需要 `DEEPSEEK_API_KEY`。每次命令运行一组裁剪加回合内压缩，限制为 30 次主模型 HTTP 请求、8 次摘要 HTTP 请求和 5 分钟，包括失败的 HTTP 请求。对话窗口配置为 16,384，摘要窗口配置为 32,768。限制按请求次数和时间执行，实际费用以服务商账单为准。验收未通过时退出码非零。

输出中的 `counts` 统计已发 HTTP 请求，`commits` 统计成功持久化的摘要。`samples` 逐条记录模型调用。`full` 是完整请求的 Token 估算，`estimate` 是允许复用上次 Usage 的估算。`source` 标明是否复用。`input` 和 `output` 来自同一回复的 Usage，缺失时省略。`ms` 是到达响应结束标记的耗时，未收到结束标记时为 0。摘要额外记录去除首尾空白后的 UTF-8 字节数。版本 3 的默认估算按 UTF-8 字节数除以 4 向上取整，历史 C4 数据仍为字节估算。

## 容量验证

运行 `bun examples/long-task/Capacity.ts` 可离线回放 C5 和 C6 的服务端输入记录，比较不同窗口和预留量下的误判。运行 `bun test test/agent/capacity*.test.ts` 可检查预算边界、摘要提交和请求上限。两者均不调用付费服务。数据和判定规则见 [C6 容量验证](../../docs/CONTEXT-CAPACITY.md)。

`bun examples/long-task/CapacityProbe.ts --live` 会产生新的 DeepSeek API 费用。它发送生成的中文、TypeScript、JSON 和日志样本，限制为 8 次主模型 HTTP 请求、4 次摘要 HTTP 请求和 5 分钟。输出的 `complete` 表示是否收齐 12 次输入用量。判断预算是否漏判请查看 `samples` 中的 `missed`。

## 输入预留对照

以下命令均可离线运行，无需模型凭据。判定规则和对照结果见 [C7 输入预留验证](../../docs/INPUT-RESERVE.md)。

- `bun examples/long-task/Reserve.ts` 将 C5 和 C6 记录放入 32 个窗口，按请求阶段统计漏判、无预警漏判与误拦。
- `bun examples/long-task/ReserveTask.ts` 用离线模型实际执行 18 组任务。表中 `chunks` 和 `merges` 统计分块及合并调用，`commits` 统计写入会话的累计摘要，`over` 只在模拟模型报告输入量时有值。
- `bun test test/agent/reserve*.test.ts` 检查前缀计量、对照数据和摘要后的工单号。

## Skill 目录预算对照

`bun --no-env-file examples/long-task/CatalogTask.ts` 在 8,192、16,384、32,768 三个主窗口分别运行静态和动态目录任务。使用 240 个合成 Skill、固定模型响应和本地模拟 Usage。报告记录初始目录名称数及估算开销、首个实际请求的展示数、主模型与摘要调用数、完整请求估算、模拟溢出与重试次数，以及原工单号和任务验收结果。容量拒绝发生在首个请求前时，首个发送名称数和请求数均为零。

运行 `bun --no-env-file test test/agent/catalog-task.test.ts test/workspace-tools/catalog-budget.test.ts` 检查这些长任务和真实插件装配的目录行为。完整数据和模拟用量计算规则见 [B4.3](../../docs/CONTEXT-BUDGET-RESEARCH.md#b43-长任务对照与回归)。

## 测试

`bun test test/agent/long-task*.test.ts` 覆盖证据遗漏、步数上限、Headless 中断与恢复、模型重试、请求上限及真实 Provider 的出站请求结构。HTTP 测试使用本地替身，不调用付费接口。实验结果见 [C4 记录](../../docs/LONG-TASK-VALIDATION-PLAN.md) 和 [C5 复验](../../docs/TOKEN-ESTIMATION-BIAS.md#c5-复验)。

## 如何读工具和计量报告

`tools.requested` 统计主模型流里由宿主处理的工具调用。`queued`、`started`、`succeeded` 和 `failed` 分别统计 Session 里的入队、启动、成功和失败记录。主模型在步数上限处提出的调用可能没有入队，校验失败的调用也不会启动。离线报告只统计日志里的事件。

- `invalid` 按与注册时相同的三个静态 Schema 核对已入队的已知工具参数。`unknown` 单独统计未注册工具。两项都是入队记录的分类，不与失败总量相加。
- `longestFailureRun` 按结果提交顺序统计最长连续失败次数。首次重现配置错误时，`check` 应失败一次。
- `tools.edits` 统计成功的配置修改，`duplicateEdits` 统计超出一次的成功修改。外层 `edits` 保留原有含义，统计进入编辑处理器的尝试，包括未能应用的修改。
- 主模型样本的 `requested` 按请求统计工具调用。摘要样本的 `budget` 记录生成阶段、计量单位和本次输出目标。直接摘要、分块和合并分别标为 `direct`、`chunk` 和 `merge`。
- 真实实验的 `taskSuccess` 表示文件与回复验收结果。`success` 还要求至少提交一次摘要，确保实验实际覆盖了回合内压缩。
- 版本 3 的 `measured` 是本地校验通过的前缀输入 Token 数。它已计入 `estimate`。适配器将缺报的缓存分项也转成 0，因此 `cacheRead` 只记录报告为正的缓存读取量。它已包含在 `input` 中。
- C5 复验增加了 `inputHasTicket` 和 `summaryHasTicket`。前者检查本次请求中是否有原工单号，后者只检查摘要回复。两者均只记录布尔值。
- 运行 `bun examples/long-task/Analyze.ts --detail` 可离线复算已发布的四组数据。前两组的全量估算以字节为单位，后两组已换算成 Token。
