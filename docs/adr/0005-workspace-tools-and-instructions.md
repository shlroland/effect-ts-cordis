# 工作区工具与项目指令的设计决策

本文记录原生 Agent 从查找文件、读取、修改、验证到加载项目指令的决策依据。工具配置和返回字段见 [Workspace tools](../../packages/workspace-tools/README.md)。

## 1. 统一工具入口与执行时机

模型声明需要工具名称、说明和 JSON Schema，执行函数需要校验后的 TypeScript 输入。`makeTool` 从 Standard Schema 推导参数类型，避免每个工具都手写类型约束。Tools 负责校验、审批和调用，具体文件操作留给工作区模块。

AgentLoop 在模型流产生完整调用时入队。允许并行的读取可以重叠执行，独占调用等待前面的并行组，并挡住后续调用。模型流结束且整批工具都已完成，才发下一次请求。这样即使完成顺序与调用顺序不同，也能按调用 ID 把结果配回原来的请求。当前的批次和执行屏障已经能表达这组依赖，工具图和 PTC 留到需要模型编程编排工具时再处理。

依据见 [Tools](../../packages/agent-runtime/src/Tools.ts)、[AgentLoop](../../packages/agent-runtime/src/AgentLoop.ts) 和 [单一驱动的决策](0004-one-agent-loop-driver.md)。

## 2. Read 按行分页

[Read](../../packages/workspace-tools/src/read/Read.ts) 接受从 1 开始的行号。搜索命中能直接转成读取位置，模型也能使用返回的下一页行号继续读。

- 行数限制控制大量短行，字节限制控制极长行。两个限制同时生效。
- 通过受 Scope 管理的文件句柄分块读取。每次只解码本次实际读取的字节，流式解码保留跨块的多字节字符。多看后续内容即可判断是否还有一页，省去扫描整份文件统计总行数的成本。
- 下一行放不下时，返回已读的完整行及继续位置。首个目标行本身就超限时，返回行号和限制，避免下一页不断指向同一行。单行压缩代码可由启用的 shell 分字节查看，单纯用行号筛选仍可能选中整个超长行。
- 二进制和非法 UTF-8 进入错误通道。校验覆盖已经消费的块，分页期间外部写入可能改变后续行号。

实现见 [FileReader](../../packages/workspace-tools/src/read/FileReader.ts)。

## 3. Write 和 Edit 共享文件发布流程

完整覆盖和局部替换共享 [FileMutation](../../packages/workspace-tools/src/mutation/FileMutation.ts)。同一插件实例内的写入共用一把锁，编辑在锁内完成读取、匹配和发布，避免两个并发编辑从同一份旧内容出发相互覆盖。

临时目录建在目标文件的父目录下，保证暂存文件和目标路径位于同一文件系统。写完内容、恢复普通权限位后用一次 rename 发布。失败或取消时 Scope 回收暂存目录。已经创建的父目录可能保留，发布完成后的取消也会保留新内容。外部进程不受插件锁约束。

拒绝直接替换符号链接，避免用户对修改链接本身和修改目标文件产生歧义。替换路径会产生新的文件实体，其他硬链接继续引用旧实体。

实现见 [FileMutation](../../packages/workspace-tools/src/mutation/FileMutation.ts)。

## 4. Edit 采用 Pi 风格的文本替换

模型更容易给出待替换文本和新文本，行号则可能在前一次修改后变化。保留单次和批量两种输入，所有匹配都以同一份原文为准。

先统一换行查找精确匹配，必要时归一化 Unicode、标点及行尾空白。模糊匹配增加命中机会，也会让不同片段变得相同，因此要求唯一匹配并拒绝重叠。全部检查通过才发布，未修改的行保留原始内容与换行，文件头的 BOM 单独保留。`apply_patch` 暂缓到需要跨文件补丁语义时再评估。

实现见 [EditText](../../packages/workspace-tools/src/mutation/EditText.ts)。

## 5. Shell 负责验证与超长输出

[Shell](../../packages/workspace-tools/src/shell/ShellRunner.ts) 是可选插件。macOS 和 Linux 默认使用 `/bin/sh -c`，宿主可指定绝对解释器路径，例如依赖 Bash 语法时配置 `/bin/bash`。Effect 的 ChildProcessSpawner 将进程生命周期绑定到 Scope。正常退出保留退出码，非零退出也带回诊断信息。超时返回已收集的预览，取消时清理进程。

借鉴 Pi 保留输出尾部的做法。编译错误、测试汇总通常在末尾。合并标准输出与错误输出，用环形缓冲区限制内存。字节上限额外保留一个前导字节，用来判断截断处是否恰好位于行首。再按行数倒数裁剪，处理末尾换行和 UTF-8 边界。

首次超限时将已有字节和触发超限的块一起写入日志，此后继续追加。模型收到尾部预览和完整日志路径，可自行决定是否调用 read。落盘失败仍返回预览和错误。临时日志由插件管理，卸载后历史中的路径可能已经失效。

实现见 [ShellRunner](../../packages/workspace-tools/src/shell/ShellRunner.ts) 和 [ShellOutput](../../packages/workspace-tools/src/shell/ShellOutput.ts)。

## 6. Service 的边界

[工作区工具](../../packages/workspace-tools/src/WorkspaceTools.ts)将工具声明和执行逻辑分开。Read、Shell 以及后来加入的 Ripgrep 在插件内使用原生 Effect 服务和 Layer。测试可以替换平台能力，模型输入和审批集中在 Tools。共享配置 Workspace 由 Cordis Plugin.service 提供，让独立加载的插件复用一个工作区。Write 和 Edit 的锁由同一个文件插件创建，生命周期跟随插件实例。

## 7. Search 与 UTF-8 解码

参照 OpenCode 将 [Ripgrep](../../packages/workspace-tools/src/search/Ripgrep.ts) 封装为独立执行服务。直接传递参数，使用 `--no-config --json` 读取结构化结果，避免拼接 shell 命令或解析带冒号的文件名。宿主通过 PATH 或 rgPath 提供可执行文件，缺失时给出可操作的错误。匹配数、输出字节数和执行时间各有预算，长行只保留命中附近的预览。绝对路径与行号可以接续 read。

严格 UTF-8 解码使用小型工厂。每次读取拥有独立解码器，防止流式解码的残留字节进入另一个文件。`fatal` 让非法编码显式失败，`ignoreBOM` 让上层决定如何处理开头的 U+FEFF。编辑保留它，Markdown 指令去除它。终端输出允许替换字符，以便尽量保留诊断信息。

实现见 [Ripgrep](../../packages/workspace-tools/src/search/Ripgrep.ts) 和 [Utf8](../../packages/workspace-tools/src/text/Utf8.ts)。

## 8. 确定工作区与初始规则

[Workspace](../../packages/workspace-tools/src/workspace/Workspace.ts) 区分 cwd 和 root。工具以 cwd 解析相对路径，显式的工具 cwd 仍然优先。指令以 root 为发现边界。默认向上寻找最近的 .git 目录或文件，兼容 Git worktree，普通目录回退到 cwd。显式 root 必须包含 cwd。工具访问权限由宿主和 Tools 审批控制。

从 root 到 cwd 逐层选择 AGENTS.md，同目录缺失时回退到 CLAUDE.md。Cursor 常驻规则与显式 Markdown 文件可以补充约定。按真实路径检查边界和去重，来源路径随正文进入模型请求。分块读取时最多额外探测一个字节，区分恰好达到上限和真正超限。

实现见 [Workspace](../../packages/workspace-tools/src/workspace/Workspace.ts) 和 [InstructionReader](../../packages/workspace-tools/src/workspace/InstructionReader.ts)。

## 9. 通过 Session 追加动态指令

第一版在插件启动时注册静态 SystemPrompt 段。若把新发现的目录指令继续插到请求开头，变化位置之后的大段对话将失去复用旧前缀的机会。保留基础 system 消息，将工作区指令记录成带来源的 context 事件。发送给模型时只投影正文，角色为 user。这样能保留既有请求前缀，实际命中还取决于提供商、模型、工具定义和缓存有效期。[前缀匹配说明](https://developers.openai.com/api/docs/guides/prompt-caching)

- Pi 用结构化 system 增量更新，部分模型需要把增量合回开头。我们希望同一套消息投影适用于多种提供商。[Pi 扩展文档](https://github.com/earendil-works/pi/blob/8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2/packages/coding-agent/docs/extensions.md#L657)
- DSH 将基线和后续更新作为带来源的消息持久化。我们也采用成功操作后发现规则的时机。首次直接 write 或 edit 已经完成，模型从下一次请求起才能依据新规则行动。要求首写前遵守特定规则的项目应将它放在常驻指令中。[DSH 设计](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/context/agent-instructions/README.md#model-experience)
- OpenCode 依据模型可见历史去重。我们从 contextHistory 中提取成功文件操作的绝对路径和仍可见的规则版本。回退、压缩和恢复后以当前分支为准，避免进程级集合误判。[OpenCode 发现规则](https://opencode.ai/docs/instructions/#discovery)
- Codex 比较已展示的指令快照，变化时发送替换或移除说明。我们以来源路径和 SHA-256 逐文件比较，每次合并成一条增量消息。[Codex 快照](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/core/src/context/world_state/agents_md.rs#L44)

AgentLoop 在构建模型请求时调用 `ContextMessages.prepare`，包括自动压缩触发的 refreshRequest。指令插件使用已提交的 read、write、edit 结果，自动沿用实际工具 cwd 和整批执行顺序。搜索结果可能覆盖大量目录，shell 命令也很难可靠地推断文件访问范围，因此这两类结果不触发目录发现。

每条新增指令都会增加可见历史长度。单文件和当前生效规则集的字节预算限制正文体积，历史由上下文压缩管理。压缩移走的基线可在重建请求时重新加入。子目录访问记录也被压缩掉时，下次访问该目录会再次发现规则。

实现见 [Instructions](../../packages/workspace-tools/src/workspace/Instructions.ts) 和 [InstructionResolver](../../packages/workspace-tools/src/workspace/InstructionResolver.ts)。[集成测试](../../test/workspace-tools/instructions.test.ts) 对比连续模型请求的完整消息前缀，并覆盖并行读取、变更、移除、会话隔离、JSONL 恢复、回退和压缩。

## 10. 分离上下文计算与提交

最初通过串行事件把 history 和 append 一起传给插件。append 会修改其他监听器持有的数组。后面的插件失败时，前面的插件可能已经写入部分消息。改成先计算、再统一提交后，所有 Provider 都读取同一份可见历史，任何一个准备失败，整批上下文都留待下次重新计算。

### 声明式上下文

ContextMessages 的生命周期跟随 AgentLoop 插件，服务只保存按名称注册的 Provider。每次 prepare 从空的增量集合开始。仅清空集合无法去重，因为 Provider 仍可能每次都返回同一份内容。

每个 Provider 按稳定的键返回当前完整状态，框架用来源名称隔离不同 Provider 的同名键。它从可见的 context 消息恢复版本，将每个键的内容摘要与旧版本比较。新增、替换和移除由 Provider 自定义措辞，结果按注册的 order 排列。移除记录用 null 标记，之后同名键再次出现时可以重新注入。

例如同一个工作区在三个 Step 中依次提供 A、A+B、A+B。每步新增的消息分别包含 A、B、空集合。只调用 prepare 时，Session 尚未变化。成功提交后再次准备，已有的 A 和 B 才会被判定为可见。

### 一次性通知

异步通知没有可重复查询的完整状态。插件用 session.enqueueContext 把通知投递到对应会话的内存队列。相同文本的两次投递代表两次事件，通知的 metadata 也不参与声明式版本比较。

每个 Step 首次构建请求时，AgentLoop 让 session.commitContext 将声明式增量和当前队列按顺序一起提交。多条消息用一个 context-batch 记录一次性写入，兼容只支持单记录追加的会话适配器。历史投影再将它展开为独立的 context 消息。写入失败保留待处理通知，成功后只移除本次取出的前缀，写入期间的新通知继续等待。

同一步内的 refreshRequest 重新检查声明式状态，后到的通知等下一步处理。通知的消费以会话写入成功为准。模型调用失败时，重试可复用已提交的历史。进程退出会丢失尚未提交的内存通知。已提交的通知遵循与其他历史消息相同的压缩和回退规则。

实现见 [ContextMessages](../../packages/agent-runtime/src/ContextMessages.ts)、[Session](../../packages/agent-runtime/src/Session.ts) 和 [AgentLoop](../../packages/agent-runtime/src/AgentLoop.ts)。[上下文测试](../../test/agent/context-messages.test.ts) 覆盖 Provider 失败、写入失败、并发投递、重复刷新和跨会话隔离。

## 11. 在模型请求中合并相邻的 user 消息

有些聊天模板要求 user 和 assistant 交替出现。用户输入后注入工作区指令、连续投递多条通知，或在失败的 Turn 之后继续输入，都可能产生相邻的 user 消息。Session 需要保留每个事件的来源、版本和投递语义，所以只在 [toPrompt](../../packages/agent-runtime/src/AgentPrompt.ts) 构建模型请求时合并。

每个事件对应一个独立的 TextPart。用户输入保持原样，自动注入的正文用 `<context>` 标记，内部 source 和 metadata 留在会话中。标记帮助模型区分内容，不赋予额外权限。仅支持字符串的适配器需要按顺序拼接各段并加上分隔符。

分组以模型可见的消息为准。没有生成可见回复的失败记录不会打断分组。遇到可见的 assistant 消息就结束当前分组。工具结果按调用 ID 和名称与对应的调用配对，后续上下文在整组结果之后另起一条 user 消息。

## 12. Skills 的发现和调用

项目指令随工作区生效，Skill 由用户点名或由模型根据任务选择。两者共享 Workspace 的目录边界。Skills 插件启动时只解析 SKILL.md 开头有界的 YAML 元数据。工具描述列出名称和用途，正文按需加载。目录顺序固定，正文更新不会改变工具定义。新增文件或修改元数据后需要重载插件。

用户主目录中的 Skill 可能包含其他项目的约定，也可能与项目内的 Skill 重名。默认只查工作区，额外目录由配置指定。多条路径指向同一目录时按真实路径去重。

同名时选第一份元数据有效的定义，让子项目可以覆盖上层约定。优先级从 cwd 逐层向上到 root，同一层依次查找 .agents、.claude、.opencode、.pi，最后按配置顺序查找额外目录。同一个来源内按子目录名排序后深度优先遍历。默认静默选用，开启 `warnOnConflict` 后才在诊断和日志中列出选中与忽略的路径。先确定唯一来源再应用调用限制和目录预算，避免切换入口绕过高优先级定义的限制。

模型调用 skill 工具时，由 Tools 执行参数校验和审批，正文随 ToolResult 返回。用户输入以 `/skill:name` 或 `/skill name` 开头时，插件通过 InputContextProvider 提供一次性上下文，原始任务文本保留在用户消息里。两种入口分别检查 disable-model-invocation 和 user-invocable。显式展开只读取已发现的指令文件，不走模型工具审批。两种方式都不执行脚本，不会从 allowed-tools 获得额外权限。相对资源以返回的 baseDir 为基准，后续访问继续走相应工具的权限检查。

如果每次扫描 history 寻找调用命令，恢复旧会话时就可能用今天的 Skill 改写过去的任务。AgentLoop 只在每步首次准备请求时传入本次新接收的用户输入，包括中途追加的 steering。InputContextProvider 和其他 Provider 一起准备，整批成功后才提交。重复点名会再次加载，同一步刷新或历史回放只使用已经写入会话的正文。压缩后这段正文与普通历史一起参与摘要。

实现见 [Skills](../../packages/workspace-tools/src/skills/Skills.ts)、[SkillCatalog](../../packages/workspace-tools/src/skills/SkillCatalog.ts) 和 [SkillFile](../../packages/workspace-tools/src/skills/SkillFile.ts)。[集成测试](../../test/workspace-tools/skills.test.ts) 覆盖两种调用、目录与字节预算、冲突、卸载、刷新和 JSONL 恢复。
