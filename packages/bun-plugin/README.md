# @etsc/bun-plugin

用 TypeScript 推导每个插件节点需要等待的服务。Bun 在加载模块时把服务键写进节点，宿主仍按 Registry 的激活状态和当前 realm 等待、卸载和重载。推导期间不会执行生成器。

## 运行示例

从仓库根目录运行 `bun examples/bun-plugin/Run.ts`。示例先挂载消费者，提供者就绪后输出 `Hello, Cordis!`。也可以使用示例目录自己的 `bunfig.toml`。

```sh
cd examples/bun-plugin
bun run ./Run.ts
```

工作区里的应用需要安装 `@etsc/core` 和 `effect`，并把 `@etsc/bun-plugin` 和 `typescript@7.1.2` 加入开发依赖。在应用运行目录的 `bunfig.toml` 中分别配置运行和测试。

```toml
preload = ["@etsc/bun-plugin"]

[test]
preload = ["@etsc/bun-plugin"]
```

```ts
import { Plugin } from "@etsc/bun-plugin/auto"
import { App } from "@etsc/core"

const Greeting = Plugin.service("demo/greeting")<{
  readonly greet: (name: string) => string
}>()
const Welcome = Plugin.service("demo/welcome")<string>()

const welcome = Plugin.effect(Welcome, function*() {
  const greeting = yield* Greeting
  return greeting.greet("Cordis")
})
const greeting = Plugin.effect(Greeting, function*() {
  return { greet: (name) => `Hello, ${name}!` }
})

export const launch = App.launch(Plugin.mergeAll(welcome, greeting))
```

`Greeting` 决定返回对象的类型，`name` 自动推导为 `string`。`yield* Greeting` 会让 `welcome` 在运行时等待 `greeting` 提供服务。

推荐从 `@etsc/bun-plugin/auto` 导入 `Plugin`。它告诉 `tsc` 这些节点在运行前会补齐等待清单，类型里仍保留正文所需的宿主服务。漏配转换时，构造节点会抛出 `InvalidRequirement`。直接从 `@etsc/core` 导入的简写调用也会在启用插件时转换，但普通 `tsc --noEmit` 仍按 core 的 `Unlisted` 规则检查这些调用。

## 发布插件

预加载只覆盖本地运行和测试。使用 `Bun.build` 时显式传入插件，让依赖清单随 JavaScript 入口一起发布。将 `@etsc/core` 和 `effect` 留给宿主，允许 Bun 打包 `/auto` 中的构造函数。这样消费者无需安装 TypeScript 或启用预加载。

```ts
import { requirements } from "@etsc/bun-plugin/build"

await Bun.build({
  entrypoints: ["./src/Plugin.ts"],
  outdir: "./dist",
  target: "bun",
  external: ["@etsc/core", "effect"],
  plugins: [requirements]
})
```

## 推导范围

- 在 monorepo 中，可以从 `@etsc/bun-plugin/build` 导入 `makeRequirements(directory)`，让 Bun 只接管指定目录下的源码。仓库的[预加载入口](../../examples/Preload.ts)把范围限制在 `examples/`，根目录的 `bunfig.toml` 在运行和测试时都加载这个入口。
- 支持本地 ESM 的 `.ts`、`.mts` 和 `.tsx` 文件。跳过 `node_modules`。仅在使用 ESM 的应用里启用，预加载会接管匹配文件的读取。其他负责读取同一文件的 Bun 插件可能产生冲突。
- 使用具名导入 `import { Plugin }` 或 `import { Plugin as P }`，直接调用 `Plugin.effect(tag, setup)`、`Plugin.gen(setup)`。通过对象解构、二次封装后传递构造函数、使用展开参数等写法不在转换范围内。
- 首次推导时启动 Worker，复用 TypeScript 7 的异步客户端。每次加载都按最近的 tsconfig 创建新快照，读取当前文件及其导入。同步加载会等待分析结果，超时后下一次加载会重建 Worker。请单独运行 `tsc --noEmit` 进行完整类型检查。
- 每个调用独立读取返回图的 `R`，只提取带 `PluginId` 品牌的字面量键。保留准确环境类型的辅助函数能传递依赖。普通 Context 服务、`Effect.serviceOption` 和已经局部提供的服务不会产生硬等待。避免用类型断言隐藏需求。
- 条件分支的依赖取并集。互斥的服务应在选择插件节点时分开。自依赖和无法确定的动态键会报错。需要显式声明时，可用 core 原有的数组或命名依赖重载。
- 插件只等待、从不读取的依赖需要额外写 `.pipe(Plugin.requires(gate))`。
