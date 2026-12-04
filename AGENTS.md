# AGENTS.md

这是 DeepSeek Harness（DSH）的设置同步插件。安装、配置与使用见 [README](README.md)，英文版在
[README.en.md](README.en.md)；怎么构建、怎么在 DSH 里手动验证见 [开发说明](docs/development.md)，
发布见 [发布流程](docs/releasing.md)，设计取舍见 [决策记录](.agents/notes/AGENTS.md)，`docs/` 这一层的
写作规范见 [docs/AGENTS.md](docs/AGENTS.md)。文档、提交信息、给维护者的报告一律用中文。

## 文档分工

每条信息只写一处，别处放链接或一句话指过去：

| 文档 | 写什么 |
| --- | --- |
| `README.md` / `README.en.md` | 安装、配置、使用与同步范围；两份的键与结构保持对齐 |
| `AGENTS.md` | 本文件：协作约定、提交信息规矩、验证清单、硬约束 |
| `.agents/notes/` | 决策的依据、被否决的备选方案与代价；一条决策一篇 |
| `docs/AGENTS.md` | `docs/` 这一层的文档规范与写作规则 |
| `docs/development.md` | 目录结构、逐文件职责、本地命令、在 DSH 里手动验证 |
| `docs/releasing.md` | 发布流程：首版为什么必须手动发、推标签之后工作流做什么 |

一次改动**引入了新的决策**（安全边界、默认值、对外契约、快照格式、修掉一个有现象可查的缺陷）时，
与代码同一个提交里写一篇决策记录，判据见 [.agents/notes/AGENTS.md](.agents/notes/AGENTS.md)；已经有
一篇记录持有该决策就更新它，不新建重复记录。措辞调整与纯局部实现细节豁免。

## 说人话

文档、提交信息、PR 描述和给维护者的报告都写清谁做什么、条件、结果；术语第一次出现先解释。不用
「收口」「闭环」这类词代替动作，不写只表态度的句子；技术术语照 DSH 官方口径保留，不为了口语化把
准确说法换掉。

## 官方文档

上游说法以官方文档站为准（<https://deepseek-harness.github.io/deepseek-harness/>，中英双语）。
与本插件关系最近的几页：

- [Web Client](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/web-client)：
  包边界的规矩，以及页面两侧「Host 半侧 / 浏览器半侧」的叫法。
- [客户端模块](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/client-modules)：
  浏览器产物的经典脚本契约，以及 `dsh.client` 里 `inject` 与 `external` 的分工。
- [客户端 Slots](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/slots)：
  插件挂到页面上的位置怎么注册、什么时候渲染。
- [新增设置卡片](https://deepseek-harness.github.io/deepseek-harness/reference/cookbook/adding-a-settings-card)：
  设置卡怎么按命名空间配对两侧。

本插件的同步面板在插件详情页里；术语跟着官方走，代码、注释、界面文案与文档同一套。
## 提交信息

**只写这个提交做了什么、为什么这么做、有什么取舍。** 明确不要写：

- 维护者/作者本人的使用面或口述（「我完全没机会用这个东西」这类）；
- 谁报的（「用户报的」「用户截图报的」）——把现象与量到的数字写出来就够了；
- 演化过程（「原本是…后来改成…」）——直接写最终形态。

其余规矩：

- 语言按上面的「说人话」：标题和正文直接写动作与结果，不用「收口」「闭环」这类词。
- 中文 conventional commits：`feat / fix / docs / refactor / test / build / chore`；破坏性变更加
  `!`，并在正文单独写一段 **破坏性**（对外契约、装过旧版的人会遇到什么）。
- 正文手折行，每行 ≤ 100 字符；一段一件事；一次逻辑改动一个提交，连带改动的文档与测试并入同一提交。
- 数字只写实测值：测试条数（`tests / pass / fail / skipped`）、包内文件数、量出来的字节数。
  机制细节可以引用文件与函数名，但不要复述 diff。
- **标题一句话说完「改了什么」，不写解释性括号**。main 只走 squash，PR 标题就是 main 上那一句提交
  主题，所以标题得自己站得住；「（补充说明）」会让它变成一句正文带脚注。要补充的东西——现象、
  原因、量到的数字、代价——都进正文；塞不下说明这件事该**拆成两个提交或两个 PR**。

## 修改代码时

- 宿主负责读取设置和凭据、加解密、访问 WebDAV 和写入。浏览器通过宿主提供的接口展示预览和发起
  确认。修改两端时，核对插件详情页与聊天工具能否走同一套手动同步规则。
- 修改同步行为时核对仅本机规则、确认值、远端写入条件、本机补丁文件变化与部分写入结果。测试用虚构
  配置和凭据，保留秘密路径、`!!js` 表达式与文本原值的保护。规则依据见
  [按配置补丁同步](.agents/notes/implemented/architecture/2026-12-04-profile-patch-sync.md) 与
  [配置同步与确认](.agents/notes/implemented/architecture/2026-11-29-sync-rules.md)。
- 修改插件入口、依赖或构建配置后运行 `pnpm check`，并确认打包后的宿主入口和网页入口可以由各自
  的加载器读取。各命令的用途见 [开发说明](docs/development.md)。
- 构建文件由 `pnpm build` 生成。源码、用户说明与现有决策随行为改动一起更新。涉及兼容性、安全边界
  或默认行为的取舍，按 [决策记录](.agents/notes/AGENTS.md) 补充理由。

## 验证（提交前必须全绿）

```sh
pnpm install
pnpm check
```

`pnpm check` 依次跑类型检查、构建、测试与安装包检查；每一条命令的用途见
[开发说明](docs/development.md)。单独跑 `pnpm check:package` 之前要先 `pnpm build`。改了同步行为、
凭据写入或网页接口时，再按 [开发说明](docs/development.md) 在 DSH 里手动验一遍。

## 硬约束

违反一次就静默坏掉、且每轮都要在上下文里的门：

- **浏览器半侧只 `require` 平台基线模块**：`react`、`react/jsx-runtime`、官方控件库
  `@deepseek-ai/dsh-client-ui-primitives/client`。这三个在 `tsdown.config.ts` 的 `clientExternals`
  里保持外置，其余内联；`scripts/check-package.mjs` 会核对浏览器脚本只请求这三个模块。要引新的
  非基线模块，先确认宿主提供它，再同时改那张表与检查脚本。
- **控制件用官方控件库**（`Button`、`Input`、`Switch`），本页 CSS 只写布局挂钩、不画控件外观；
  类名一律 `dsh-settings-sync` 前缀。
- **产物形状固定**：宿主是 ESM 的 `lib/index.js`，浏览器是经典脚本 `lib/client.js`
  （`window.__ModuleLoader__.load({ id, factory })`，模块 id 等于包名）。`package.json` 的 `files`
  白名单决定进包内容，改包结构要同步 `scripts/check-package.mjs` 的必需文件清单。
- **秘密不进设置、不进聊天**：WebDAV 密码与同步加密密钥只走 DSH 的凭据存储（配置里放凭据名：
  `passwordRef`、`keyEnv`），聊天工具的说明里明确不向用户索要凭据。配置同步排除 DSH 标为秘密的
  路径与 `!!js` 表达式，文本值的预览只显示占位描述。凭据文件使用独立的加密快照，预览只显示数量。
- **先预览、后写入**：任何一次同步先列出将改动的条目与键，用户确认后才写。没收到写入结果时如实报告，
  不能当成成功。

## Git

- **main 走 PR**：服务端有一条启用的 `default` ruleset——禁删除、禁强推、要求线性历史
  （`merge` 这类会留下 merge commit 的方式被拒）、改动必须经 PR、必须名为 `check` 的检查通过；
  没有 bypass，管理员也绕不过，`git push origin main` 会被 `GH013` 拒掉，`--force` 更不行。
  所以改动一律「推分支 → 开 PR → 合并」，检查名就是 `.github/workflows/ci.yml` 里的 job id
  `check`，PR 会自动触发同一个工作流。
- **合并方式用 squash**：ruleset 要求线性历史；仓库设置里只开了 squash 这一种合并方式，所以
  main 上每个 PR 只留一笔，提交信息就是 PR 标题，分支内部怎么切、有几个提交都不影响 main 的
  形状。
- **PR 小而单一**：squash 之后 main 上只剩 PR 标题，所以那个标题必须是这一笔改动的完整说明，
  一个 PR 一件事；凑了几件事就拆成多个 PR，后面的改动依赖前面的改动时**叠成 stacked PR**
  （各自以它前面那个分支为 base，前一个合了再把自己的 base 改回 main），不要为了少开 PR 把它们
  压进同一个标题里。
- **PR 标题按约定式提交写**：标题就是 main 上那一笔提交主题，形状要是 `feat: …` / `fix: …`
  这种。
- **没有明确指示不合并**：推分支、开 PR、把 PR 链接与验证结果交出来是默认动作；合并这件事要等
  维护者明说——`check` 绿了也只说明「可以合」，不说明「该我合」。
- **分支名带类型前缀**：`fix/…`、`chore/…`、`docs/…` 这种，前缀用这个分支最终要合的那个提交
  的类型。
- **改写历史前先留一个备份 ref**，并在报告里给出新旧 sha 的对应关系，以及「树有没有变化」的
  核对方式。
- 发布只由 `v` 开头的标签触发，见 [发布流程](docs/releasing.md)。