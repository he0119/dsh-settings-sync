# TypeScript 源码与两种插件入口

## 问题

宿主和浏览器共享同一个插件包，由不同的加载器读入。宿主用 Node.js 加载 JavaScript 模块，网页则用 DSH 的模块加载器注册浏览器插件。迁移到 TypeScript 要维持这两条加载路径和已安装插件使用的包入口。

## 决策

用 tsdown 从 `src/index.ts` 生成宿主的 JavaScript 模块 `lib/index.js`，从 `src/client/index.ts` 生成浏览器的经典脚本 `lib/client.js`，并将宿主类型声明放在 `lib/types/`。宿主和浏览器入口在包里分别用 `.` 和 `./client` 导出。

浏览器脚本通过 `window.__ModuleLoader__.load(...)` 注册。它用 DSH 加载器提供的 `require` 读取 React 和官方界面控件库，其他浏览器依赖由 tsdown 内联。包检查会用模拟加载器执行脚本，检查注册名称、依赖和导出。构建设置见 [tsdown.config.ts](../../tsdown.config.ts)。

Node.js 24 的内置测试运行器用 `node --test` 直接运行 TypeScript 测试。类型检查、构建和检查打包清单各有对应命令。命令与入口职责见 [开发说明](../../docs/development.md)。

## 备选方案与代价

- 继续维护 JavaScript 和单独的类型声明，会让源码接口与声明各自更新。由构建生成声明，可以用同一份源码维护签名。
- 给宿主和浏览器提供同一种模块，会要求其中一侧改变现有加载方式。分别生成入口后，入口、外置依赖或资源变化时需要检查两份产物。
- 先把测试编译为 JavaScript 再执行，会增加一道构建步骤。直接运行测试使用 Node.js 24 的类型擦除能力，因此 TypeScript 测试仍需单独做类型检查。
