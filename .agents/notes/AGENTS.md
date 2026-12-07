# 决策记录

每篇记录一个会影响后续维护的决定。写清问题、采用的做法、考虑过的备选方案和实际后果。

## 目录与命名

路径是 `.agents/notes/<生命周期>/<类别>/<yyyy-mm-dd>-<标题>.md`：

- 生命周期：`proposed/`（还没做）、`implemented/`（已采用）、`rejected/`（否决过）。目录名与第三行
  `Status:` 必须一致；`rejected/` 的 Status 还要写一句原因。
- 类别：`feature`、`bug-fix`、`simplification`、`architecture`、`process`、`testing`。新增一类要同时改
  `test/notes.test.ts` 与这份说明。
- 文件名用记录写下的日期加英文短标题。

## 每篇的骨架

第 1 行 `# Agent Note: <标题>`，第 2 行空行，第 3 行 `Status: implemented`（或 `proposed`、
`rejected — 原因`），第 4 行空行；正文从 `## Problem` 开始，`implemented/` 下还要有 `## Decision`、
`## Alternatives considered`、`## Consequences`，且不出现 `## Proposal` 这类提案用语。格式由
[test/notes.test.ts](../../test/notes.test.ts) 核。

## 什么时候写

更改安全边界、默认行为、对外接口、远端文件或构建产物时，先检查是否已有同一主题的记录；已有就更新，
不新建重复记录。改错字或调整局部实现时，更新受影响的源码或文档即可。当前安装和使用方法见
[README](../../README.md)，开发步骤见 [开发说明](../../docs/development.md)。

## 现有记录

- [TypeScript 源码与两种插件入口](implemented/architecture/2026-11-29-typescript-build.md)
- [配置同步与确认](implemented/architecture/2026-11-29-sync-rules.md)
- [按配置补丁同步](implemented/architecture/2026-12-04-profile-patch-sync.md)
- [凭据文件同步](implemented/architecture/2026-12-01-credentials-sync.md)
- [同步范围读取失败时显示原因](implemented/bug-fix/2026-12-05-scope-list-error-copy.md)
- [下载时跳过本机没有的条目](implemented/bug-fix/2026-12-05-download-skips-missing-entries.md)
- [同步前备份与恢复](implemented/architecture/2026-12-07-sync-backup-restore.md)
- [同步历史及设备来源](implemented/architecture/2026-12-07-sync-history.md)
- [本机状态使用官方存储](implemented/architecture/2026-12-07-official-storage.md)
