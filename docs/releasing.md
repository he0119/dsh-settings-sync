# 发布配置同步插件

发布使用 GitHub Actions 和 npm 可信发布。版本标签 `vX.Y.Z` 必须指向 `main` 历史中的提交，并与该提交的 `package.json` 版本一致。工作流先运行 `pnpm check`，再发布 npm 包和创建 GitHub Release。预发布版本会使用 npm 的 `next` 标签，并在 GitHub 标为预发布。

## 首次配置

如果 npm 上还没有 `@he0119/dsh-settings-sync`，先用有权限的 npm 账号通过 `pnpm publish` 发布第一个版本。然后打开该包的 npm 设置，登记 GitHub Actions 可信发布者。仓库所有者填 `he0119`，仓库填 `dsh-settings-sync`，工作流文件名填 `publish.yml`，环境留空，并允许 `npm publish`（npm 界面上的动作名，与本地用哪个 CLI 无关）。构建来源证明要求公开 GitHub 仓库和公开 npm 包。

## 发布后续版本

将更新后的版本号合入 `main`，然后在对应提交创建并推送标签。以 `0.1.1` 为例。

```sh
git tag -a v0.1.1 -m v0.1.1
git push origin v0.1.1
```

在 GitHub Actions 查看 `Publish` 运行结果。若标签版本已在 npm 发布，工作流会继续补建缺失的 GitHub Release。
