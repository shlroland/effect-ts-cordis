# AgentLoop 取舍

状态：目标形状。当前代码是第一刀，还不是这个形状。[当前循环](../packages/agent-runtime/src/AgentLoop.ts) · [决定](adr/0004-one-agent-loop-driver.md)

四家循环是同一个骨架上的策略差别，不各写一套。驱动保持一份 `Sessions`、`Tools` 和 `Llm`。循环是挂在 Instance Scope 里的一个 Effect：收件箱有工作就走一步，流式请求，把结果写入日志，再决定继续或停止。插件卸载时，这一轮的工具 fiber 随 Scope 收掉。

对照来源：本地 DSH 的 `ReactLoopAgent`；Pi `packages/agent/src/agent-loop.ts`（`badlogic/pi-mono` `0aadb223`）；OpenCode `v2.0.11` `ab60f08c69` 的 `packages/core/src/session/runner/`；Codex `main` 的 `codex-rs/core/src/session/turn.rs`（2026-12-04 读取）。

## 相同的骨架

先收下输入，请求模型，有工具调用就执行并把结果送回。没有工具调用，且没有更优先的输入时停下。Turn 是用户这一轮，step 是其中一次模型请求。中途插话和「模型还要调工具」是两件事。

DSH 和 OpenCode 最接近：都从日志重建下一步，都区分步边界和轮边界。Pi 是这个骨架的内存版。Codex 在同一骨架上增加了流内抢占，以及工具与流重叠。

## 分叉

|        | DSH                                        | Pi                                        | OpenCode                                   | Codex                                      |
| ------ | ------------------------------------------ | ----------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| 记录   | 会话日志，下一步从日志重建                 | 内存消息数组，函数返回新消息              | SQLite 日志，drain 只问还有没有工作        | 会话 rollout，一个 turn 内多次采样         |
| 工具   | 整段流结束后批量执行                       | 整段消息结束后再跑；默认可并行            | 流里出现 `tool-call` 就 fork，结束再汇合   | 流里放进 `FuturesOrdered`                  |
| 插话   | `next-step` 在步边界，`next-turn` 等这轮停 | steering 进当前内层，follow-up 等本来要停 | `steer` 在步边界，`queue` 等空闲           | 第一次采样不被排队输入插队；steer 可掐断流 |
| 谁再跑 | `kick` 里 `while (turn())`                 | 调用方再调 `runAgentLoop`                 | 会话 `wake`，多次唤醒合成一次 drain        | turn 自己决定要不要再采样                  |
| 失败   | `AbortSignal` 到处检查；半截工具补进日志   | 错误或中止结束这次 run                    | `Cause` 区分中断和失败；没输出才重试同一条 | 同一次采样内重试；压缩失败不丢掉已有回答   |

## 留下什么，不搬什么

DSH 留下日志是请求来源、`next-turn` / `next-step`、turn/step 边界写入日志、失败时补上未完成的工具结果、工具带回的补充上下文进入 `next-step`。不搬 `AbortController`、手写 phase 和成片的 `throwIfAborted`。

Pi 留下一步的形状：截断的工具调用直接失败，不执行；某个工具可以要求整批顺序执行。不把内存数组当成记录，压缩也不只留在循环外的钩子里。

OpenCode 留下实现方式：`Stream` 里 `forkScoped`，结束再汇合，打断则 `interruptAll`，结算放在 `uninterruptibleMask` 里。本地工具调用决定要不要继续。步数到顶后用 `toolChoice: "none"` 再要一次纯文本。不搬 location、`Moved` / `Reloaded` 和整份表结构。跨进程接着跑靠日志，不靠 Effect。

Codex 留下两条约束：一个 turn 的第一次采样不被排队输入插队；压缩失败不能吞掉已经生成的回答。邮箱抢占、guardian、code-mode 先不做。

## 目标形状

- **记录**用 DSH。追加事件，下一步从日志重建。内存投影不够。
- **插话**用 DSH。空闲才取 `next-turn`，步边界才取 `next-step`。
- **工具**用 OpenCode。流里出现调用就 fork，流结束再汇合。截断的调用按 Pi 失败。
- **中断**用 OpenCode。中断和失败分成两种 `Cause`。取消了也要把半截助手消息和未完成的工具写入日志。
- **停止**用两边的交集。没有本地工具调用，且 `next-step` 为空，这个 turn 才结束。
- **重试和压缩**用 Codex 的约束。还没有任何输出才在同一步重试。已经有回答时，压缩失败只记下失败，不回滚回答。

要对照行为时只切换两项，不复制循环：工具是「流里就开工」还是「整段结束再跑」；插话是「步边界插入」「等这轮停」，还是「掐断当前流」。掐断当前流等流式循环跑通再加。

## 当前第一刀

[AgentLoop.ts](../packages/agent-runtime/src/AgentLoop.ts) 已经有 `runTurn`：从 `Session.history` 组 prompt，调用一次性 `Llm.generate`，同一条回复里的工具串行执行，结果按调用 ID 写回。`maxSteps` 默认 16。失败追加 `turn-failed`。这还没有模型事件流、`next-turn` / `next-step` 收件箱，也还没有流内 fork。没有事件流就做不出边收边跑的工具。
