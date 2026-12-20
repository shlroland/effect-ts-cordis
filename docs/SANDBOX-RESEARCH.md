# Agent 沙箱实现调研

2026-12-19 · 供[功能路线](AGENT-FEATURE-PLAN.md#功能路线)的沙箱阶段选型。依据公开文档、源码与本地检出，未运行各产品或验证隔离强度。下文建议尚未实施。

**建议让文件工具和进程工具使用同一个工作区执行环境。** 最先验证的场景是禁止读取工作区内的测试密钥文件。直接读取、搜索、Shell 以及 Shell 启动的程序都应看不到内容。只限制写入或只包装 Shell 都无法满足这个目标。

**2026-12-20 补充。** 以下保留最初的容器优先方案及验收用例。[六个运行时版本的 macOS 初测](SANDBOX-REUSE-RESEARCH.md#实测结果)验证了受限进程中的文件操作和搜索。日常本地开发建议先验证原生后端，固定镜像和独立副本场景保留 [Docker 方案](DOCKER-ENVIRONMENT-PLAN.md)。

## 五种实现的取舍

| 项目                                                                                                                                                     | 策略在哪里生效                                                                                                                                                                                                                    | 值得借鉴的设计与限制                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [Codex](https://developers.openai.com/codex/concepts/sandboxing)                                                                                         | 本地命令受系统限制，macOS 使用 Seatbelt，Linux 支持 bubblewrap。[工具调度器](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/orchestrator.rs)根据审批策略决定是否允许升级重试                                   | 分开表示工具调用审批与实际执行权限。沙箱拒绝、普通命令失败和允许扩大权限是三个独立判断                                         |
| [Claude Code](https://code.claude.com/docs/en/sandboxing)                                                                                                | 可选的 Bash 沙箱约束命令。默认仍可读取大量宿主文件。[开源运行时](https://github.com/anthropics/sandbox-runtime)用系统机制限制进程，再通过宿主代理过滤网络                                                                         | 适合本地命令适配。需要另行覆盖直接文件访问，且需控制沙箱外重试。官方建议用容器或虚拟机限制整个 Claude Code                     |
| [Gemini CLI](https://geminicli.com/docs/cli/sandbox/)                                                                                                    | [启动器](https://github.com/google-gemini/gemini-cli/blob/main/packages/cli/src/utils/sandbox.ts)支持在容器内启动 CLI，也支持 macOS Seatbelt。默认 Seatbelt 配置允许广泛读取与联网                                                | 整体启动减少遗漏入口的机会，但模型通信也要能工作。项目启动脚本和自定义策略受目录信任控制，避免未受信仓库自己决定权限           |
| [OpenHands](https://docs.openhands.dev/sdk/arch/workspace)                                                                                               | Workspace 统一命令与文件传输，Local 走本地进程，Remote 经 HTTP 访问 agent-server。[Docker 后端](https://docs.openhands.dev/openhands/usage/sandboxes/docker)在容器内运行服务                                                      | 很适合作为接口参考。文件、命令、工作目录和生命周期绑定到同一环境。容器挂载决定哪些宿主数据可见，网络仍需单独配置               |
| [DeepSeek Harness 进程沙箱](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/subsystems/sandbox.zh.md) | 每次调用按 Session 解析策略，进程后端包装 argv，[文件后端](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/fs/fs-sandbox/README.zh.md)独立约束变更。依据本地检出 181d6850a | 最接近本项目插件结构。后端报告完整或部分执行。其模式针对文件效果，文件后端保留本地读取，网络另计。这里需要单独建模读权限与网络 |

## 当前仓库的执行路径

- [Workspace](../packages/workspace-tools/src/workspace/Workspace.ts) 在宿主解析 cwd 和 root。远端或容器内的绝对路径可能与宿主不同，应在实际执行环境中解析并校验。
- [ShellRunner](../packages/workspace-tools/src/shell/ShellRunner.ts) 和 [Ripgrep](../packages/workspace-tools/src/search/Ripgrep.ts) 分别使用 ChildProcessSpawner。保留搜索的 argv 调用方式，避免拼接成 Shell 字符串。Shell 输出暂存及截断由宿主管理，避免把日志目录暴露给命令。
- [FileReader](../packages/workspace-tools/src/read/FileReader.ts)、[FileMutation](../packages/workspace-tools/src/mutation/FileMutation.ts) 直接拿 FileSystem。[指令加载](../packages/workspace-tools/src/workspace/InstructionReader.ts)、[Skill 资源](../packages/workspace-tools/src/skills/SkillResources.ts)也有读取入口。工作区内容遵守统一策略，宿主安装的 Skill 通过显式资源入口提供，避免挂载整个用户目录。
- [agent-permissions](../packages/agent-permissions/README.md) 负责调用前的规则、授权和审批。允许一次 Shell 调用不会自动把针对 read 的拒绝规则施加到其子进程。需要跨工具强制执行的限制应明确写入环境策略。

## 建议验证的设计

1. **每个 Session 绑定执行环境。** 复用现有 Workspace 元数据，给工作区工具提供配套的文件操作和进程启动服务。宿主保留模型凭据、审批、会话持久化和日志。Local 实现保留原有行为，明确报告无隔离。只替换工具依赖，避免全局替换宿主 FileSystem。
2. **按调用确定有效策略。** 宿主指定最大可访问范围，Session 和单次授权均受它约束。独立表达可读范围、可写范围、临时目录、网络和环境变量。后端逐项报告能否执行，要求隔离而能力不足时直接拒绝。保留拒绝原因，禁止静默切回 Local。普通非零退出码不触发升级，防止重复执行已有副作用的命令。
3. **首个隔离原型优先验证容器内工具进程。** 仅向容器提供受控工作副本、私有临时目录和必要运行依赖，默认断网，不传模型密钥、宿主代理套接字或容器管理接口。文件操作与 rg、Shell 都在容器内执行。工作副本需验证改动同步与冲突处理。若直接挂载工作区，必须说明可见的敏感文件和可写宿主路径，不能宣称整目录挂载能隐藏其中的密钥。
4. **再评估本地系统后端。** 对比 Seatbelt、bubblewrap 和 Anthropic 运行时的启动开销、依赖及并发策略隔离。若使用进程包装器，可让文件操作也在受限辅助进程内运行。只在宿主先检查路径再打开文件会留下路径被替换的窗口。域名放行需要限制直连并管理代理，单设代理环境变量不足以强制执行。

## 原型验收

| 测试                                                       | 通过条件                                                                   |
| ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| 同一份允许文件与禁止文件，分别经过 read、rg、Shell、孙进程 | 允许文件可以读取，禁止内容不出现在返回值、搜索结果或日志中                 |
| 只读、工作区可写、越界符号链接、执行期间替换路径           | 合法编辑成功，受保护文件和工作区外哨兵文件保持不变                         |
| 断网、宿主凭据及两个并发 Session                           | 工具与子进程均无法连接受控测试端点，拿不到宿主测试密钥或另一会话的私有文件 |
| 超时、取消、后端缺失、策略不支持                           | 后代进程停止，临时资源回收，无法隔离时宿主没有执行命令                     |
| 本地兼容性和开销                                           | 回归现有工具测试，记录冷启动、热调用、搜索耗时与大输出截断行为             |

上述边界覆盖接入执行环境的工作区工具。任意宿主插件仍能直接调用系统 API。以后接入 MCP 时要分别处理本地服务进程与远程服务授权，远程服务执行的操作超出本地沙箱的控制范围。
