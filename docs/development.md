# 开发配置同步插件

安装、配置和使用见 [README](../README.md)，协作约定见 [AGENTS.md](../AGENTS.md)，构建和同步的取舍见 [决策记录](../.agents/notes/AGENTS.md)。版本发布见 [发布说明](releasing.md)。

## 本地命令

使用 Node.js 24.22.3 和 pnpm 12.23.0。先运行 `pnpm install` 安装开发依赖。脚本定义见 [package.json](../package.json)。

| 命令 | 用途 |
| --- | --- |
| `pnpm typecheck` | 检查 TypeScript 类型。 |
| `pnpm build` | 用 tsdown 生成宿主入口、网页入口和类型声明。 |
| `pnpm test` | 用 Node.js 内置的 `node --test` 运行 TypeScript 测试。 |
| `pnpm check:package` | 检查 npm 打包内容。单独运行时先构建。 |
| `pnpm check` | 依次运行类型检查、构建、测试和打包检查。 |

## 源码入口与产物

| 位置 | 职责 |
| --- | --- |
| [src/index.ts](../src/index.ts) | 宿主入口，注册网页接口，读取配置与凭据，运行自动同步。构建后为 `lib/index.js`。 |
| [src/client/index.ts](../src/client/index.ts) | 浏览器入口，在插件详情页展示同步配置、预览、确认和结果。构建后为 `lib/client.js`。 |
| `src/` 中的宿主模块 | 按职责实现同步比较与写入、快照格式和加密、WebDAV 请求、同步范围、网页接口。 |
| `test/` | 插件测试，覆盖同步与网页接口。 |
| `lib/types/` | 构建生成的宿主类型声明。 |
| [cordis.patch.yml](../cordis.patch.yml)、[package.json](../package.json) | DSH 加载用的配置补丁、宿主与网页的包入口以及打包文件清单。 |
| [scripts/check-package.mjs](../scripts/check-package.mjs) | 检查安装包的文件清单、入口声明，以及浏览器脚本的注册与导出。 |

## 在 DSH 中验证

运行 `pnpm build` 后，用 `npx @deepseek-ai/dsh@alpha plugin --profile <name> add <本仓库的绝对路径>` 装进你正在用的 profile。使用临时 WebDAV 目录、测试密钥和可恢复的设置值，验证网页能加载、预览能显示条目与键，以及手动确认后的变化符合预览。

如果这次改动涉及自动同步，让两台测试设备先建立相同的快照，再验证单边变化会同步、同一个键双边改动会提示确认。修改了凭据或配置写入时，还要验证：预览里凭据只显示名称和新增、覆盖的数量，不显示内容；
同步范围里凭据排在配置上面；取消勾选的凭据不会被搬动；写入中断后能看到已保存的条目。
