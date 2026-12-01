# 配置同步

通过 WebDAV 在两台设备之间上传和下载选定的 DeepSeek Harness（DSH）设置。在网页端的插件详情里查看改动并确认写入。远端文件使用 AES-256-GCM 加密。

## 安装

需要 DSH `0.2.3-alpha.3` 及以上，两台设备各装一次。

```sh
npx @deepseek-ai/dsh@alpha plugin --profile web add @he0119/dsh-settings-sync
```

`web` 是 profile 名，换成你在用的那个；装完重启它（`npx @deepseek-ai/dsh@alpha web`）。

## 配置

在 WebDAV 服务器上创建存放快照的目录。可在终端用 `openssl rand -hex 32` 生成一次密钥，在两台设备的插件详情页填写同一份「同步加密密钥」。也可以通过本机凭据存储或启动环境设置 `DSH_SETTINGS_SYNC_KEY`。

在两台设备的插件详情页找到「同步配置」，填写以 `/` 结尾的 HTTPS WebDAV 目录地址。插件会使用目录下的 `dsh-settings.bin`，也可以沿用已有的完整文件地址。服务器需要登录时，同时填写用户名和密码，再点击「保存设置」。密码保存在 DSH 凭据存储中，留空会保留已保存的密码。使用启动环境时可继续通过 `DSH_SETTINGS_SYNC_PASSWORD` 提供密码。同步字段 `fields` 可在配置补丁 `cordis.patch.yml` 中按下例设置。

```yaml
- id: settings-sync
  config:
    sync:
      url: https://dav.example.com/dsh/settings.bin
      username: alice
      fields:
        - agent-loop:maxParallelToolCalls
```

`sync.passwordRef` 可指定 WebDAV 密码的凭据引用名，默认是 `DSH_SETTINGS_SYNC_PASSWORD`。已有 `sync.passwordEnv` 配置仍可读取。`sync.keyEnv` 可指定加密密钥的凭据名。两台设备需要使用同一个文件地址和同一份加密密钥。

## 使用

- 自动同步默认关闭。首次同步时请先手动上传或下载。启用并保存「自动同步」后，DSH 在运行期间每分钟检查一次。单边改动会自动同步，两边改了同一字段时需要手动确认。DSH 重启后会从两边相同的字段重新建立比较基准，尚有差异的字段需要手动确认。
- 确认插件已启用，在网页端打开 **插件 → 配置同步**，找到「同步配置」。点击「预览上传」或「预览下载」，检查会改动的字段，再点击「确认上传」或「确认下载」。点击「取消」可放弃这次预览。
- 使用聊天时也可以按以下方式操作。
- 在源设备的聊天中说「预览上传 DSH 配置到 WebDAV」。确认展示的字段后，说「应用这次上传」。
- 在另一台设备上说「预览从 WebDAV 下载 DSH 配置」。确认字段后，说「应用这次下载」。
- 聊天里的 `sync_settings` 工具用 `direction: push` 上传，用 `direction: pull` 下载。首次调用省略 `confirmation`，助手在收到用户确认后按同一方向带上预览结果中的 `confirmation`。工具用此值检查本机设置和远端文件是否仍与预览一致。用户确认通过聊天完成。

## 同步范围

在「同步范围」里展开插件和设置分组，勾选字段后点击「保存设置」。手动和自动同步共用这份设置清单。
也可以在配置补丁里设置 `sync.fields`。

在插件详情的「凭据同步」区，先选择上传或下载方向，再展开来源端的凭据分组，勾选这次要同步的条目。清单只显示名称，默认
全部未选中。预览会显示新增和覆盖的数量，确认后才写入所选条目。WebDAV 使用独立的加密文件，文件名
为设置快照文件名加 `.credentials.bin`。本机用于同步的 WebDAV 密码和加密密钥留在原设备。自动同步
开关只适用于普通设置。聊天工具使用 `scope: credentials` 和 `selection`，其中每项是 `ref:名称` 或
`record:范围/标识`。

- 字段写成 `插件条目 ID:字段名`，嵌套字段用点分隔。条目 ID 可从 DSH 的 Cordis 配置或插件信息查到。两台设备都需要启用对应插件。可同步 DSH 设置接口提供的实时生效字段，值可以是布尔值、数字或短文本。选择后，工具会验证当前值是否可同步。
- 插件只同步所选字段。上传保留快照里的其他字段，下载保留快照中缺失字段的本机值。预览会显示布尔值和数字在写入前后的变化。文本只显示字段名，避免内容进入聊天记录。DSH 标记为秘密的字段不能同步。手动选择文本字段前，请确认其内容适合在设备间共享。
- 下载按插件条目保存。若其中一项写入失败，工具会列出已经保存的字段。处理错误后，可重新预览剩余改动。
- WebDAV 需要支持带条件的 `PUT` 请求，更新现有文件还需要强 ETag（用于标记文件版本）。服务器返回重定向时，请改用最终文件地址。

## 开发

使用 Node.js 24.22.3 和 pnpm 12.23.0。在仓库目录运行 `pnpm install` 安装依赖，运行 `pnpm check` 检查类型、构建、测试和安装包。源码入口、单项命令与本地验证步骤见 [开发说明](docs/development.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。
