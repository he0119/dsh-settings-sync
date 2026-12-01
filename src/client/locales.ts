export const namespace = 'dsh-settings-sync'

const zh = {
  title: '同步配置', connection: 'WebDAV', operations: '普通设置同步', introduction: '选择同步方向，检查将改变的字段，再确认写入。',
  credentialsOperations: '手动同步凭据',
  credentialsIntroduction: '凭据文件在上传前加密，只能手动同步。下载时会合并凭据并覆盖本机同名凭据，保留本机的 WebDAV 密码和同步加密密钥。',
  credentialsPush: '预览上传凭据', credentialsPull: '预览下载凭据',
  credentialsRequestFailed: '无法同步凭据。请检查 WebDAV 设置和同步加密密钥，再试一次。',
  credentialsOutcomeUnknown: '未收到凭据写入结果。请重新预览，核对本机和远端的凭据是否仍有差异。',
  push: '预览上传', pull: '预览下载', applyPush: '确认上传', applyPull: '确认下载', cancel: '取消',
  preview: '改动预览', previewing: '正在读取同步差异…', applying: '正在应用改动…',
  requestFailed: '无法完成同步请求。请确认插件已启用，刷新页面后重试。',
  outcomeUnknown: '未收到写入结果。请重新预览，核对哪些字段已经同步。',
  address: 'WebDAV 地址', addressHint: '填写 HTTPS 目录地址，目录以 / 结尾。也可以填写已有同步文件的完整地址。',
  auto: '自动同步设置', autoHint: '每分钟检查一次普通设置。两边有冲突时请手动确认。',
  username: '用户名', usernameHint: '服务器需要登录时填写。', password: 'WebDAV 登录密码',
  syncKey: '同步加密密钥', syncKeyHint: '填写 64 位十六进制密钥。参与同步的设备需要使用同一份密钥。留空保留原值。',
  invalidKey: '请输入 64 位十六进制密钥。', keyWriteFailed: '凭据服务未保存同步加密密钥。', sameRef: '请为登录密码和同步密钥使用不同的凭据名称。',
  passwordHint: '填写新密码，留空保留原密码。', configured: '已配置', notConfigured: '未设置',
  discard: '放弃改动', readOnly: '当前设置为只读。',
  invalidUsername: '用户名不能含冒号或控制字符。', passwordNeedsUser: '填写密码时也要填写用户名。',
  settingsConflict: '设置已变化或宿主拒绝了保存，请重新读取设置。', passwordWriteFailed: '凭据服务未保存密码。',
  passwordUnavailable: '凭据存储当前不可用。',
  save: '保存设置', saving: '正在保存设置…', saved: '设置已保存。', reloadAddress: '重新读取设置',
  addressError: '无法读取或保存 WebDAV 设置。', loadingAddress: '正在读取设置…', dirtyAddress: '保存设置后即可预览同步。',
}

const en = {
  title: 'Sync settings', connection: 'WebDAV', operations: 'Settings sync', introduction: 'Choose a direction and review the fields before confirming the write.',
  credentialsOperations: 'Manual credential sync',
  credentialsIntroduction: 'The credentials file is encrypted before upload and can only be synced manually. Downloading merges credentials and overwrites entries with the same name, while keeping this device’s WebDAV password and sync encryption key.',
  credentialsPush: 'Preview credential upload', credentialsPull: 'Preview credential download',
  credentialsRequestFailed: 'Credential sync failed. Check your WebDAV settings and sync encryption key, then try again.',
  credentialsOutcomeUnknown: 'The credential write result was not received. Preview again to check whether local and remote credentials still differ.',
  push: 'Preview upload', pull: 'Preview download', applyPush: 'Confirm upload', applyPull: 'Confirm download', cancel: 'Cancel',
  preview: 'Changes to review', previewing: 'Reading changes…', applying: 'Applying changes…',
  requestFailed: 'The sync request failed. Check that the plugin is enabled, then refresh and try again.',
  outcomeUnknown: 'The write result was not received. Preview again to check which fields were synced.',
  address: 'WebDAV URL', addressHint: 'Use an HTTPS directory URL ending in /, or the full URL of an existing sync file.',
  auto: 'Automatic settings sync', autoHint: 'Checks settings once a minute. Review conflicting changes manually.',
  username: 'Username', usernameHint: 'Enter a username if the server requires sign-in.', password: 'WebDAV password',
  syncKey: 'Sync encryption key', syncKeyHint: 'Enter a 64-character hexadecimal key. Use the same key on each device. Leave blank to keep it.',
  invalidKey: 'Enter a 64-character hexadecimal key.', keyWriteFailed: 'The credential service did not save the encryption key.', sameRef: 'Use separate credential references for the password and encryption key.',
  passwordHint: 'Enter a new password or leave blank to keep the current one.', configured: 'Configured', notConfigured: 'Not set',
  discard: 'Discard changes', readOnly: 'These settings are read-only.',
  invalidUsername: 'The username cannot contain colons or control characters.', passwordNeedsUser: 'Enter a username with the password.',
  settingsConflict: 'The settings changed or the host rejected the save. Reload the settings.', passwordWriteFailed: 'The credential service did not save the password.',
  passwordUnavailable: 'Credential storage is unavailable.',
  save: 'Save settings', saving: 'Saving settings…', saved: 'Settings saved.', reloadAddress: 'Reload settings',
  addressError: 'The WebDAV settings could not be loaded or saved.', loadingAddress: 'Loading settings…', dirtyAddress: 'Save the settings to preview changes.',
} satisfies Record<keyof typeof zh, string>

export const dictionaries = { zh, en }
export type Translate = (key: keyof typeof zh) => string
