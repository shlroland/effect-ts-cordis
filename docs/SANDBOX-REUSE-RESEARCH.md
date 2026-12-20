# OpenCode 与 Pi 沙箱复用调研

2026-12-20 · macOS 26.6.2 x86_64 · Bun 1.5.0 · [当前实现计划](AGENT-FEATURE-PLAN.md#当前实现计划)

**建议先验证原生沙箱，复用底层运行时，保留 Docker 作为独立后端。** 本次核对了五个插件的源码，在仓库外测试了三个运行时的六个发布版本。ETSC 尚未接入真实沙箱，运行时选型待定。

## 对已有计划的调整

[原沙箱调研](SANDBOX-RESEARCH.md)优先考虑容器，便于在受控副本上同时验证文件、进程与网络。对日常本地开发，原生沙箱能直接使用授权范围内的工具链。这次实测也验证了受限 Bun 进程可以同时执行文件操作和启动搜索子进程，值得优先验证整条工具路径。

[已有 Environment](../packages/environment/src/Environment.ts#L48-L107) 已能为一个插件图绑定文件与进程服务。Local 使用宿主权限。需要不同强制策略的并发成员应各自取得独立绑定。多个 Session 共享一个绑定时也共享执行环境。宿主审批决定某次工具能否启动，执行环境负责在运行期间限制资源访问。

[Docker 实施计划](DOCKER-ENVIRONMENT-PLAN.md)仍适用于固定镜像、独立工作副本、资源配额与差异交付。本文建议调整验证顺序，两种后端共用同一组访问边界用例。

## 能复用哪一层

插件依赖各自宿主的工具钩子、交互和生命周期，不能直接注册为 ETSC 的 `EnvironmentProvider`。可复用的是命令包装、原生策略生成和网络代理。ETSC 负责绑定身份、有效权限、命令参数、输出、取消、审批和资源释放。

| 运行时                                                                           | 插件声明的依赖范围              | 本次测试       | 与 ETSC 相关的取舍                                                                       |
| -------------------------------------------------------------------------------- | ------------------------------- | -------------- | ---------------------------------------------------------------------------------------- |
| [@anthropic-ai/sandbox-runtime](https://github.com/anthropics/sandbox-runtime)   | isanchez31 的插件使用 `^0.0.83` | 0.0.83、0.0.84 | 导出进程级单例。优先验证每个独立策略一个管理进程，避免不同绑定轮流修改全局配置           |
| [@carderne/sandbox-runtime](https://github.com/carderne/sandbox-runtime)         | pi-sandbox 使用 `^0.0.81`       | 0.0.81、0.0.82 | 有 `createSandboxManager()`。优先验证同进程多绑定，每个绑定单独初始化、授权和释放        |
| [@bramvanoploo/sandbox-runtime](https://github.com/bramvanoploo/sandbox-runtime) | Bram 的插件使用 `^0.5.2`        | 0.5.2、0.9.5   | 有独立工厂。0.9.5 增加逐命令网络名单接口，未导出旧版的 `wrapWithSandboxArgv`。保留为候选 |

每行第二个实测版本均超出该插件声明的版本范围。升级需要复核接口和配置。Bram 的两个受测版本声明 Node ≥26.13.0，Bun 实测仅覆盖下述用例。

### 适配边界

- **管理进程和受限进程分别负责什么？** 受信任的管理端持有策略和代理。建议只包装固定的工作区辅助进程，经标准输入输出传入结构化请求。辅助进程在限制内处理文件、目录枚举、项目指令、Skill 读取、rg 和 Shell。模型凭据、审批、会话日志与代理管理端留在限制外。这个内部通道可独立于客户端双向 RPC 验证。
- **为什么不能只包装 Shell？** 当前 Local 直接使用宿主文件系统。若仅替换进程启动，直接读写和隐式加载仍需单独限制。只有所有声明覆盖的入口均通过同一策略的验证，才能对外声明工作区已隔离。宿主插件、外部 MCP 服务和网页请求分别审查。
- **参数和凭据如何处理？** 在受测的官方 0.0.83 中，macOS 的 `wrapWithSandboxArgv` 接受命令文本，返回的启动参数仍通过 Shell 执行，环境包含宿主变量。`spawnSandboxed` 仅用于 Windows MXC。启动时显式筛选环境变量，rg 的参数数组在受限进程内原样传递，避免拼接命令文本。
- **如何处理失败？** 需要隔离时，依赖缺失、策略不支持、初始化失败或绑定断开都应显式失败，禁止静默回到 Local。执行后失联要保留操作 ID，结果未知时先核对副作用。PTC 和批量操作中的子调用仍须逐项授权。

## 实测结果

[原始输出](sandbox-reuse/results.json)与[发布包版本、许可和完整性记录](sandbox-reuse/versions.tsv)一并保存。每个版本运行一组，共六组，十次实例检查。所有版本均通过下列单实例用例。四个提供工厂的版本还通过双实例用例。

| 检查                     | 观察结果                                                                              | 接入要求                                               |
| ------------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 普通命令和错误输出       | 退出码 7、stdout 和 stderr 分开保留                                                   | 命令自身失败不能触发扩大权限重试                       |
| Shell 与 Bun 文件访问    | 本目录读写成功，对方文件读取被拒，Bun 读写对方目录均返回 `EPERM`，宿主确认无新文件    | 直接文件 API 也要处于所选限制内                        |
| Bun 启动 rg 搜索两个文件 | stdout 有合法匹配，stderr 指出拒绝访问，退出码 2                                      | 保留合法结果与错误，标明搜索不完整，避免误报无匹配     |
| A、B 同进程并发运行      | 两者的代理端口不同，目录权限分别生效。释放 A 后 B 仍可读自己的文件且不能读取 A 的文件 | 绑定独立释放。端口不同仅证明代理分开分配，网络规则另测 |

在独立临时目录核对 npm 发布包完整性，禁用安装脚本。六组共用 `@pondwader/socks5-server` 1.0.10、`commander` 12.1.0、`node-forge` 1.4.0、`zod` 3.25.76。清空继承环境，仅设置 PATH、临时 HOME 和 TMPDIR，用 Bun 的 `--no-env-file` 启动。A 和 B 各有一份不同内容的文件。A 可写自己的目录，明确禁止读写 B。支持工厂时同时为 B 应用对称策略。只检查这两个目录。

原始数据的 `checks` 按 A、B 排列，单例只有 A。`normal`、`denied`、`rg` 和 `bAfterResetA` 内的命令记录依次给出退出码、stdout、stderr。未运行完整插件宿主、ETSC 集成、Linux、Windows、真实网络请求、进程树取消或持续压力测试。没有可用于性能排序的数据。

## 建议实施与验收

| 阶段                | 状态           | 通过条件                                                                                                                     |
| ------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| S0 复用调研         | 已完成本机初测 | 记录插件接入点、发布版本、单实例访问结果和双实例释放结果                                                                     |
| S1 策略与适配选型   | 待验证         | 对照官方独立管理进程与 Carderne 多实例。核对能力声明、依赖、授权撤销、并发与取消，测冷启动、常驻内存和热调用，再选首个适配器 |
| S2 受限工作区       | 待实现         | macOS 下用同一绑定验证文件读写、目录、指令和 Skill 读取、rg、Shell 和后代进程。保留分流输出、部分搜索结果与取消语义          |
| S3 跨平台与隔离验收 | 待验证         | 在 Linux Bubblewrap 上复跑，分别验证网络限制、凭据过滤、越界链接、绑定失效、并发策略和资源回收。按平台公布已验证能力         |
| S4 容器后端         | 已有方案       | 验证受控副本、网络、资源上限、差异导出及冲突检测。评估是否共用工作区辅助进程                                                 |

Windows 原生和远端执行另行评估。若优先需求改为可复现镜像或受控工作副本，可提前验证 Docker。

## 源码证据

| 条目                                                                                                                                                      | 核对结果                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Pi 官方示例移除记录](https://github.com/earendil-works/pi/commit/b4c2e92acbecdab7a1ff1cc36bde92f3206f5ddd)                                               | 2026-10-31 移除。单独发布的 pi-sandbox 仍可研究                                                                                                                                                                                       |
| [pi-sandbox 0.9.0](https://github.com/carderne/pi-sandbox/blob/feba36f26efe10f8a8d5817572d79ccc206c3320/src/extension.ts)                                 | 每个扩展实例建立管理器，覆盖 bash 与 user_bash，文件工具在 tool_call 时预检。初始化失败会通知并关闭沙箱，普通执行路径仍可用。授权与 UI 绑定                                                                                           |
| [Pi 进程适配](https://github.com/carderne/pi-sandbox/blob/feba36f26efe10f8a8d5817572d79ccc206c3320/src/sandbox-runtime.ts)                                | 运行时负责包装，扩展另行启动子进程、处理超时与中断，适配器仍需管理进程。并发关闭场景见 [测试](https://github.com/carderne/pi-sandbox/blob/feba36f26efe10f8a8d5817572d79ccc206c3320/test/session-isolation.test.ts)                    |
| [opencode-sandbox 0.7.1](https://github.com/isanchez31/opencode-sandbox-plugin/blob/8696bf9539a45321c5cfb010ea8c0ae8bef29c1f/src/v2.ts)                   | 工具上下文关联 shell.create.before，保留原始命令用于权限和历史。默认 permissive，enforce 可拦截包装失败                                                                                                                               |
| [@bramvanoploo/opencode-sandbox 0.10.2](https://github.com/bramvanoploo/opencode-sandbox/blob/8ac5cff9567fefc90159be4d9edd47f3066f67e1/src/hooks.ts#L480) | 对批量调用中的子项补查权限。文件工具为宿主拦截，Shell 才经过 OS 包装。一次性授权要按调用回收。[初始化](https://github.com/bramvanoploo/opencode-sandbox/blob/8ac5cff9567fefc90159be4d9edd47f3066f67e1/src/plugin.ts) 失败后会停用沙箱 |
| [@hamzaabili/opencode-sandbox 0.4.1](https://github.com/Hamza-Abili/opencode-sandbox/blob/d3662385f97987e3afd51e9a793d3093d94e7b98/src/app.ts)            | 自建原生启动器和工具守卫。借鉴宿主可信策略、启动探测与拒绝路径。无通用运行时导出                                                                                                                                                      |
| [@st3v3nmw/opencode-sandbox 0.2.0](https://github.com/st3v3nmw/opencode-sandbox/blob/fd1efc85fe8c6752358b31e3997621b4c8050fd9/src/setup.ts)               | 自建策略与代理，依赖 OpenCode 的 shell 与 tool 钩子                                                                                                                                                                                   |
| [DSH 181d685](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/subsystems/sandbox.zh.md)                | 文件与进程分开适配，报告 full / partial 的承诺范围。其文件效果模式不覆盖网络和全面读隔离                                                                                                                                              |
| [Codex ad29dc1](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/sandboxing/src/manager.rs)                         | 平台选择和命令变换由执行层承担，审批与执行分开                                                                                                                                                                                        |

五个插件的许可声明都是 MIT，三个运行时的 npm 许可声明都是 Apache-2.0。分发前还应核对随包二进制、声明文件和第三方许可证。本次未审计传递依赖。
