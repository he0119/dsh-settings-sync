# Agent Note: TypeScript 源码与两种插件入口

Status: implemented

## Problem

宿主和浏览器共享同一个插件包，由不同的加载器读入。宿主用 Node.js 加载 JavaScript 模块，网页用 DSH
的模块加载器注册浏览器插件。迁移到 TypeScript 要维持这两条加载路径，以及已安装插件使用的包入口。

## Decision

用 tsdown 从 `src/index.ts` 生成宿主的 ESM 模块 `lib/index.js`，从 `src/client/index.ts` 生成浏览器的
经典脚本 `lib/client.js`，宿主类型声明放在 `lib/types/`。包入口分别用 `.` 与 `./client` 导出。

浏览器脚本通过 `window.__ModuleLoader__.load(...)` 注册，用加载器提供的 `require` 读取 React 与官方
控件库，其余浏览器依赖由 tsdown 内联。包检查用模拟加载器执行脚本，核对注册名、依赖与导出；构建设置
见 [tsdown.config.ts](../../../../tsdown.config.ts)。

Node.js 24 的内置测试运行器用 `node --test` 直接运行 TypeScript 测试；类型检查、构建与打包清单各有
命令。命令与入口职责见 [开发说明](../../../../docs/development.md)。

## Alternatives considered

- 继续维护 JavaScript 和单独的类型声明，会让源码接口与声明各自更新；由构建生成声明，可以用同一份
  源码维护签名。
- 给宿主和浏览器同一种模块，会要求其中一侧改掉现有加载方式；分别生成入口后，入口、外置依赖或资源
  变化时要检查两份产物。
- 先把测试编译成 JavaScript 再执行，会多一道构建步骤；直接运行测试用 Node.js 24 的类型擦除，代价是
  TypeScript 测试仍需单独做类型检查。

## Consequences

- 两份产物各自成立：改入口、外置依赖或资源时，要同时看 `lib/index.js` 与 `lib/client.js`。
- 测试直接跑 TypeScript，类型错误不会在 `node --test` 里暴露，必须另跑类型检查。
